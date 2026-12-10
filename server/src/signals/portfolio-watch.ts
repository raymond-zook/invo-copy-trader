import type { Ctx } from '../core/context.js';
import { InvoApiError } from '../invo/client.js';
import { parseFeedPost, type ParsedFeedSignal } from '../invo/parse.js';
import { errMsg, num } from '../lib/util.js';
import { insertSignal } from './ingest.js';
import { checkSourceExits } from './source-exits.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 5;

/**
 * Most portfolio reads per minute, by kind. Invo limits each IP per group of endpoints (its
 * RateLimit headers, 2026-12-10): get_investments shares 500 requests per 5 minutes with
 * get_users_portfolios, which the unposted-trade check also uses, and /dex/* allows 100 per minute,
 * shared with the /dex/trade exit check. A round reads at most this many per minute of watch interval,
 * those read longest ago first, so many followed portfolios are read in turn instead of all at once.
 */
export const READS_PER_MINUTE = { paper: 60, live: 80 } as const;

type Kind = 'paper' | 'live';
interface WatchRow {
  portfolio_id: string; title: string | null; followed_at: Date; watch_baseline_at: Date | null; portfolio_type: string | null;
  trader_id: string; invo_user_id: string; username: string | null;
}

/** A trade wrapped as a feed post, so the feed parser and the processor apply unchanged. */
function asPost(inv: any, id: string, at: unknown) {
  return { id, createdAt: at, owner: inv.owner, update: inv };
}

/**
 * A live portfolio's position (Invo's /dex/portfolio/position list) in the trade shape get_investments
 * uses, so the same parser and processor apply. Live portfolios mirror the trader's real exchange
 * account, so their positions count as verified trades. No baseShortId: they are not /dex/trade trades,
 * and this watcher reports their closes itself.
 */
export function liveAsTrade(p: any, fp: Pick<WatchRow, 'portfolio_id' | 'title' | 'invo_user_id' | 'username'>) {
  const id = String(p?.id ?? '');
  return {
    id: `live:${id}`, baseId: `live:${id}`, baseShortId: null,
    ticker: typeof p?.assetSymbol === 'string' ? p.assetSymbol : null,
    directionLong: p?.side === 'long' ? true : p?.side === 'short' ? false : undefined,
    leverage: num(p?.leverage), entryPrice: num(p?.entryPx), closingPrice: num(p?.exitPx), entrySize: num(p?.size?.coin),
    isOpen: p?.isOpen !== false, verifiedTrade: true,
    createdAt: p?.openedAt ?? null, closedAt: p?.closedAt ?? null,
    owner: { id: fp.invo_user_id, ...(fp.username ? { username: fp.username } : {}) },
    portfolio: { id: fp.portfolio_id, ...(fp.title ? { title: fp.title } : {}), type: 'live' },
    live: { positionId: id, shortId: p?.shortId ?? null, marginMode: p?.marginMode ?? null, sizePct: num(p?.size?.pct), closeReason: p?.closeReason ?? null },
  };
}

async function paperTrades(ctx: Ctx, portfolioId: string): Promise<{ items: any[]; complete: boolean }> {
  const items: any[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await ctx.invo!.getPortfolioInvestments(portfolioId, page, PAGE_SIZE);
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return { items, complete: true };
  }
  return { items, complete: false };
}

async function livePositions(ctx: Ctx, portfolioId: string): Promise<{ items: any[]; complete: boolean }> {
  const items: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await ctx.invo!.getLivePositions(portfolioId, { isOpen: true, cursor, limit: PAGE_SIZE });
    items.push(...r.positions);
    // a list Invo is still syncing (pending, syncing, failed) may lack positions: no close is inferred from it
    if (!r.nextCursor) return { items, complete: r.sync === null || r.sync === 'ready' };
    cursor = r.nextCursor;
  }
  return { items, complete: false };
}

async function recordBaselineSource(ctx: Ctx, traderId: string, s: ParsedFeedSignal) {
  await ctx.db.query(
    `INSERT INTO source_positions(trader_id, invo_user_id, portfolio_id, base_id, base_short_id, initial_update_id, coin, direction, leverage, entry_price, last_size, status, opened_at, last_raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'open',$12,$13) ON CONFLICT (base_id) DO NOTHING`,
    [traderId, s.invoUserId, s.portfolioId, s.baseId, s.baseShortId, s.updateId, s.coin, s.direction, s.leverage, s.entryPrice, s.size,
      s.signalTime, JSON.stringify(s.raw)]);
}

/** Positions Invo no longer has at all were reported once per worker run (see liveCloses). */
const reportedMissing = new WeakMap<Ctx, Set<string>>();

/**
 * Copied live positions that left the open list: Invo's record of each says whether and at what price
 * it closed. A position Invo no longer has at all is reported (once) and its copy left alone.
 */
async function liveCloses(ctx: Ctx, fp: WatchRow, openBaseIds: string[], errors: string[]): Promise<number> {
  const gone = (await ctx.db.query(
    `SELECT DISTINCT sp.base_id, sp.coin, sp.direction FROM source_positions sp JOIN positions p ON p.source_position_id=sp.id
      WHERE sp.portfolio_id=$1 AND sp.status='open' AND p.status IN ('open','needs_review') AND sp.base_id LIKE 'live:%'
        AND NOT (sp.base_id = ANY($2))`, [fp.portfolio_id, openBaseIds])).rows;
  const who = `@${fp.username ?? fp.invo_user_id}`;
  let found = 0;
  for (const g of gone) {
    const positionId = String(g.base_id).slice('live:'.length);
    let rec: Awaited<ReturnType<NonNullable<Ctx['invo']>['getLivePosition']>>;
    try { rec = await ctx.invo!.getLivePosition(fp.portfolio_id, positionId); } catch (e) {
      errors.push(`"${fp.title ?? fp.portfolio_id}" of ${who}: checking a closed live position failed: ${errMsg(e)}`);
      continue;
    }
    if (!rec || (rec.ownerUserId && rec.ownerUserId !== fp.invo_user_id)) {
      const seen = reportedMissing.get(ctx) ?? new Set<string>();
      reportedMissing.set(ctx, seen);
      if (!seen.has(g.base_id)) {
        seen.add(g.base_id);
        const msg = `${who}'s live ${g.coin} ${g.direction} in "${fp.title ?? 'portfolio'}" left the open list, but Invo has no record of it any more. Its copy was left open: close it yourself if the trader no longer holds it.`;
        await ctx.events.system('live_position_missing', 'warn', msg, { portfolioId: fp.portfolio_id, baseId: g.base_id });
        await ctx.events.notify('api_failure', `⚠️ ${msg}`);
      }
      continue;
    }
    if (rec.position.isOpen !== false) continue; // still open: the list was momentarily incomplete
    const parsed = parseFeedPost(asPost(liveAsTrade(rec.position, fp), `${g.base_id}:close`, rec.position.closedAt ?? new Date().toISOString()));
    if (parsed.ok && await insertSignal(ctx.db, parsed.signal, 'portfolio')) found++;
  }
  return found;
}

/** Invo's type of a portfolio followed before types were stored (stored for next time). */
async function lookUpType(ctx: Ctx, fp: WatchRow): Promise<Kind> {
  const pf = (await ctx.invo!.getUserPortfolios(fp.invo_user_id)).find(p => String(p?.id) === fp.portfolio_id);
  const kind: Kind = pf?.type === 'live' ? 'live' : 'paper'; // not listed (deleted): read as before
  await ctx.db.query(`UPDATE followed_portfolios SET portfolio_type=$2 WHERE portfolio_id=$1`, [fp.portfolio_id, pf?.type ? String(pf.type) : 'paper']);
  return kind;
}

/**
 * Reads followed portfolios' open trades straight from Invo, so trades the trader never posts are
 * copied too (the feed only carries posted trades). Paper portfolios are read with
 * investments/get_investments; live portfolios, which mirror the trader's real exchange account, with
 * Invo's live position list.
 *
 * - First read after following: trades already open are recorded as baseline and never copied
 *   (a trade opened after the follow time is still copied).
 * - A trade the bot has no record of becomes an open signal; a size change of a tracked trade becomes
 *   an update signal. They go through the normal processor, so a trade that is ALSO posted is copied
 *   once (whichever source arrives second is classified as "no change").
 * - When a copied paper trade drops off the open list, the /dex/trade check runs at once, so its copy
 *   is closed at Invo's reported price instead of waiting for the next scheduled check. When a copied
 *   live position drops off, Invo's record of that position gives its close and exit price.
 * - Reads are paced (READS_PER_MINUTE); a 429 stops reads of that kind for the rest of the round.
 */
export async function watchFollowedPortfolios(ctx: Ctx): Promise<{ portfolios: number; read: number; newSignals: number; errors: number }> {
  if (!ctx.invo) return { portfolios: 0, read: 0, newSignals: 0, errors: 0 };
  const intervalSec = (await ctx.settings.getAll()).execution.portfolioWatchIntervalSec;
  const quota: Record<Kind, number> = {
    paper: Math.max(1, Math.floor(READS_PER_MINUTE.paper * intervalSec / 60)),
    live: Math.max(1, Math.floor(READS_PER_MINUTE.live * intervalSec / 60)),
  };
  const limited = new Set<Kind>(); // Invo answered 429: no more reads of that kind this round
  const rows: WatchRow[] = (await ctx.db.query(
    `SELECT fp.portfolio_id, fp.title, fp.followed_at, fp.watch_baseline_at, fp.portfolio_type, t.id AS trader_id, t.invo_user_id, t.username
       FROM followed_portfolios fp JOIN traders t ON t.id=fp.trader_id JOIN followed_traders f ON f.trader_id=t.id
      WHERE fp.status='active' AND f.status='active' ORDER BY fp.last_watched_at NULLS FIRST, fp.followed_at`)).rows;
  let newSignals = 0, attempted = 0, failed = 0;
  const errors: string[] = [];
  let checkExits = false;
  const failure = (fp: WatchRow, kind: Kind, e: unknown) => {
    failed++;
    errors.push(`"${fp.title ?? fp.portfolio_id}" of @${fp.username ?? fp.invo_user_id}: ${errMsg(e)}`);
    if (e instanceof InvoApiError && e.status === 429) limited.add(kind);
  };

  for (const fp of rows) {
    let kind: Kind;
    if (fp.portfolio_type === 'live') kind = 'live';
    else if (fp.portfolio_type) kind = 'paper';
    else {
      // followed before types were stored: one portfolio-list read (counted with paper reads) tells
      if (quota.paper <= 0 || limited.has('paper')) continue;
      quota.paper--; attempted++;
      try { kind = await lookUpType(ctx, fp); } catch (e) { failure(fp, 'paper', e); continue; }
    }
    if (quota[kind] <= 0 || limited.has(kind)) continue;
    quota[kind]--; attempted++;

    let list: { items: any[]; complete: boolean };
    try {
      list = kind === 'live' ? await livePositions(ctx, fp.portfolio_id) : await paperTrades(ctx, fp.portfolio_id);
    } catch (e) { failure(fp, kind, e); continue; }
    const own = kind === 'live'
      ? list.items.filter(p => p?.id != null && p.isOpen !== false).map(p => liveAsTrade(p, fp))
      : list.items.filter(inv => inv && inv.isOpen !== false && inv.baseId && (!inv.owner?.id || String(inv.owner.id) === fp.invo_user_id));
    const ownIds = own.map(i => String(i.baseId));
    const known = (await ctx.db.query(
      `SELECT base_id, status, last_size FROM source_positions WHERE base_id = ANY($1)`, [ownIds])).rows;
    const baseline = !fp.watch_baseline_at;
    const followedAt = new Date(fp.followed_at).getTime();

    for (const inv of own) {
      const baseId = String(inv.baseId);
      const k = known.find(x => x.base_id === baseId);
      if (!k) {
        const parsed = parseFeedPost(asPost(inv, kind === 'live' ? `${baseId}:open` : `inv:${baseId}:open`, inv.createdAt));
        if (!parsed.ok) continue;
        const createdAt = Date.parse(String(inv.createdAt ?? ''));
        if (baseline && !(createdAt >= followedAt)) {
          await insertSignal(ctx.db, parsed.signal, 'portfolio', { status: 'ignored', reason: 'already open when you followed this portfolio (baseline): not copied' });
          await recordBaselineSource(ctx, fp.trader_id, parsed.signal);
          continue;
        }
        if (await insertSignal(ctx.db, parsed.signal, 'portfolio')) newSignals++;
        continue;
      }
      if (k.status !== 'open') continue;
      const size = num(inv.entrySize) ?? num(inv.size);
      const last = num(k.last_size);
      if (size === null || last === null || Math.abs(size - last) <= Math.max(Math.abs(last), 1e-12) * 1e-9) continue;
      // a live position carries no update time: its size keys the change (a repeat read finds the same key)
      const parsed = kind === 'live'
        ? parseFeedPost(asPost(inv, `${baseId}:upd:${size}`, new Date().toISOString()))
        : parseFeedPost(asPost(inv, `inv:${baseId}:upd:${inv.updatedAt ?? size}`, inv.updatedAt ?? new Date().toISOString()));
      if (parsed.ok && await insertSignal(ctx.db, parsed.signal, 'portfolio')) newSignals++;
    }

    // tracked trades of this portfolio that are no longer open (only trusted when the list was complete)
    if (list.complete && kind === 'paper') {
      const gone = (await ctx.db.query(
        `SELECT 1 FROM source_positions sp JOIN positions p ON p.source_position_id=sp.id
          WHERE sp.portfolio_id=$1 AND sp.status='open' AND p.status IN ('open','needs_review') AND NOT (sp.base_id = ANY($2)) LIMIT 1`,
        [fp.portfolio_id, ownIds])).rows[0];
      if (gone) checkExits = true;
    }
    if (list.complete && kind === 'live') newSignals += await liveCloses(ctx, fp, ownIds, errors);
    await ctx.db.query(
      `UPDATE followed_portfolios SET last_watched_at=now(), watch_baseline_at=COALESCE(watch_baseline_at, now()),
         title=COALESCE($2, title) WHERE portfolio_id=$1`,
      [fp.portfolio_id, kind === 'paper' ? String(own.find(i => i.portfolio?.title)?.portfolio?.title ?? '').trim() || null : null]);
  }

  if (checkExits) {
    // the scheduled exit check covers it if this fails
    try { newSignals += (await checkSourceExits(ctx)).closesFound; } catch (e) { await ctx.events.system('portfolio_watch_failed', 'warn', `Exit check after a followed portfolio changed failed: ${errMsg(e)}`); }
  }
  if (errors.length) await ctx.events.system('portfolio_watch_failed', 'warn', `Reading ${errors.length} followed portfolio(s) failed: ${errors[0]}`);
  // every read failed: let the loop report it (worker health on the dashboard)
  if (attempted && failed >= attempted) throw new Error(`reading followed portfolios failed: ${errors[0]}`);
  return { portfolios: rows.length, read: attempted - failed, newSignals, errors: errors.length };
}
