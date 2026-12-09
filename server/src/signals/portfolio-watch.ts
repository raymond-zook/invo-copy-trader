import type { Ctx } from '../core/context.js';
import { n } from '../db/pool.js';
import { parseFeedPost, type ParsedFeedSignal } from '../invo/parse.js';
import { errMsg } from '../lib/util.js';
import { insertSignal } from './ingest.js';
import { checkSourceExits } from './source-exits.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 5;

/** A trade from get_investments wrapped as a feed post, so the feed parser and the processor apply unchanged. */
function asPost(inv: any, id: string, at: unknown) {
  return { id, createdAt: at, owner: inv.owner, update: inv };
}

async function openTrades(ctx: Ctx, portfolioId: string): Promise<{ items: any[]; complete: boolean }> {
  const items: any[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await ctx.invo!.getPortfolioInvestments(portfolioId, page, PAGE_SIZE);
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return { items, complete: true };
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

/**
 * Reads every followed portfolio's open trades straight from Invo, so trades the trader never posts
 * are copied too (the feed only carries posted trades).
 *
 * - First read after following: trades already open are recorded as baseline and never copied
 *   (a trade opened after the follow time is still copied).
 * - A trade the bot has no record of becomes an open signal; a size change of a tracked trade becomes
 *   an update signal. They go through the normal processor, so a trade that is ALSO posted is copied
 *   once (whichever source arrives second is classified as "no change").
 * - When a tracked trade drops off the open list, the /dex/trade check runs at once, so its copy is
 *   closed at Invo's reported price instead of waiting for the next scheduled check.
 */
export async function watchFollowedPortfolios(ctx: Ctx): Promise<{ portfolios: number; newSignals: number; errors: number }> {
  if (!ctx.invo) return { portfolios: 0, newSignals: 0, errors: 0 };
  const rows = (await ctx.db.query(
    `SELECT fp.portfolio_id, fp.title, fp.followed_at, fp.watch_baseline_at, t.id AS trader_id, t.invo_user_id, t.username
       FROM followed_portfolios fp JOIN traders t ON t.id=fp.trader_id JOIN followed_traders f ON f.trader_id=t.id
      WHERE fp.status='active' AND f.status='active' ORDER BY fp.followed_at`)).rows;
  let newSignals = 0;
  const errors: string[] = [];
  let checkExits = false;

  for (const fp of rows) {
    let list: { items: any[]; complete: boolean };
    try {
      list = await openTrades(ctx, fp.portfolio_id);
    } catch (e) {
      errors.push(`"${fp.title ?? fp.portfolio_id}" of @${fp.username ?? fp.invo_user_id}: ${errMsg(e)}`);
      continue;
    }
    const own = list.items.filter(inv => inv && inv.isOpen !== false && inv.baseId && (!inv.owner?.id || String(inv.owner.id) === fp.invo_user_id));
    const known = (await ctx.db.query(
      `SELECT base_id, status, last_size FROM source_positions WHERE base_id = ANY($1)`, [own.map(i => String(i.baseId))])).rows;
    const baseline = !fp.watch_baseline_at;
    const followedAt = new Date(fp.followed_at).getTime();

    for (const inv of own) {
      const baseId = String(inv.baseId);
      const k = known.find(x => x.base_id === baseId);
      if (!k) {
        const parsed = parseFeedPost(asPost(inv, `inv:${baseId}:open`, inv.createdAt));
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
      const size = n(inv.entrySize) ?? n(inv.size);
      const last = n(k.last_size);
      if (size === null || last === null || Math.abs(size - last) <= Math.max(Math.abs(last), 1e-12) * 1e-9) continue;
      const parsed = parseFeedPost(asPost(inv, `inv:${baseId}:upd:${inv.updatedAt ?? size}`, inv.updatedAt ?? new Date().toISOString()));
      if (parsed.ok && await insertSignal(ctx.db, parsed.signal, 'portfolio')) newSignals++;
    }

    // tracked trades of this portfolio that are no longer open (only trusted when the list was complete)
    if (list.complete) {
      const gone = (await ctx.db.query(
        `SELECT 1 FROM source_positions sp JOIN positions p ON p.source_position_id=sp.id
          WHERE sp.portfolio_id=$1 AND sp.status='open' AND p.status IN ('open','needs_review') AND NOT (sp.base_id = ANY($2)) LIMIT 1`,
        [fp.portfolio_id, own.map(i => String(i.baseId))])).rows[0];
      if (gone) checkExits = true;
    }
    await ctx.db.query(
      `UPDATE followed_portfolios SET last_watched_at=now(), watch_baseline_at=COALESCE(watch_baseline_at, now()),
         title=COALESCE($2, title) WHERE portfolio_id=$1`,
      [fp.portfolio_id, String(own.find(i => i.portfolio?.title)?.portfolio?.title ?? '').trim() || null]);
  }

  if (checkExits) {
    // the scheduled exit check covers it if this fails
    try { newSignals += (await checkSourceExits(ctx)).closesFound; } catch (e) { await ctx.events.system('portfolio_watch_failed', 'warn', `Exit check after a followed portfolio changed failed: ${errMsg(e)}`); }
  }
  if (errors.length) await ctx.events.system('portfolio_watch_failed', 'warn', `Reading ${errors.length} followed portfolio(s) failed: ${errors[0]}`);
  // every read failed: let the loop report it (worker health on the dashboard)
  if (rows.length && errors.length >= rows.length) throw new Error(`reading followed portfolios failed: ${errors[0]}`);
  return { portfolios: rows.length, newSignals, errors: errors.length };
}
