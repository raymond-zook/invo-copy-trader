import type { Ctx } from '../core/context.js';
import { n } from '../db/pool.js';
import { normalizeCoin } from '../invo/parse.js';
import { errMsg } from '../lib/util.js';

const STATE_KEY = 'unposted_trade_watch_v2';
/** a trade counts as new if it was opened after the previous check, minus this margin */
const MARGIN_MS = 120_000;

interface PortfolioSnap { title: string; count: number; assets: string[] }
interface Pending {
  portfolioId: string; title: string; coin: string; direction: 'long' | 'short';
  leverage: number | null; entry: number | null; firstSeen: string;
}
interface TraderSnap { checkedAt: string; portfolios: Record<string, PortfolioSnap>; pending: Record<string, Pending>; done: string[] }
type WatchState = Record<string, TraderSnap>;

const fmtPx = (v: number) => (Math.abs(v) >= 1000 ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(Number(v.toPrecision(6))));

/**
 * Alerts when a followed trader opens a trade in a portfolio you do NOT follow without posting it,
 * so it was not copied (followed portfolios are read directly and copied: see portfolio-watch.ts).
 *
 * Invo's portfolio summary (get_users_portfolios) names at most three open assets, so a change there
 * is only a hint: when a portfolio's count or listed assets change, its full trade list is read
 * (get_investments) and only trades OPENED since the previous check are considered. An older trade
 * that merely became visible in the summary (another one closed) is never reported.
 *
 * - First check of a trader is a baseline. A trade must stay unknown to the bot for `graceSec`
 *   (its post can arrive a little late). Each trade is reported once.
 * - Skipped for traders whose posted trades from unfollowed portfolios are not copied anyway.
 */
export async function checkUnpostedTrades(ctx: Ctx, opts: { graceSec?: number; now?: () => Date } = {}): Promise<{ checked: number; alerts: number; errors: number }> {
  if (!ctx.invo) return { checked: 0, alerts: 0, errors: 0 };
  const graceMs = (opts.graceSec ?? 90) * 1000;
  const now = (opts.now ?? (() => new Date()))();
  const traders = (await ctx.db.query(
    `SELECT t.id, t.invo_user_id, t.username FROM followed_traders f JOIN traders t ON t.id=f.trader_id
      WHERE f.status='active' AND f.copy_enabled AND f.copy_other_portfolios ORDER BY t.id`)).rows;
  const prevState = (await ctx.state.get<WatchState>(STATE_KEY)) ?? {};
  const next: WatchState = {};
  let alerts = 0;
  const errors: string[] = [];

  for (const t of traders) {
    const prev = prevState[t.id];
    const who = t.username ? `@${t.username}` : t.invo_user_id;
    let portfolios: any[];
    try {
      portfolios = await ctx.invo.getUserPortfolios(t.invo_user_id);
    } catch (e) {
      errors.push(`${who}: ${errMsg(e)}`);
      if (prev) next[t.id] = prev; // keep what we knew; the next check covers the gap
      continue;
    }
    const followed = new Set((await ctx.db.query(
      `SELECT portfolio_id FROM followed_portfolios WHERE trader_id=$1 AND status='active'`, [t.id])).rows.map(r => r.portfolio_id));
    const snap: TraderSnap = { checkedAt: now.toISOString(), portfolios: {}, pending: { ...(prev?.pending ?? {}) }, done: [...(prev?.done ?? [])] };
    next[t.id] = snap;
    const since = prev ? Date.parse(prev.checkedAt) - MARGIN_MS : null;

    for (const pf of portfolios) {
      const pfId = pf?.id != null ? String(pf.id) : null;
      if (!pfId || (pf.ownerId && pf.ownerId !== t.invo_user_id) || followed.has(pfId)) continue; // followed: read and copied directly
      const assets = ((pf.openTrades?.assets ?? []) as unknown[]).map(a => normalizeCoin(String(a))).filter(Boolean);
      const cur: PortfolioSnap = { title: String(pf.title ?? '').trim() || 'portfolio', count: Number(pf.openTrades?.count ?? assets.length) || 0, assets };
      snap.portfolios[pfId] = cur;
      if (since === null) continue; // first look at this trader: baseline
      const p = prev!.portfolios[pfId];
      const changed = !p || p.count !== cur.count || p.assets.join() !== cur.assets.join();
      if (!changed || cur.count === 0) continue;
      let trades: any[];
      try { trades = await ctx.invo.getPortfolioInvestments(pfId); } catch (e) { errors.push(`${who} "${cur.title}": ${errMsg(e)}`); continue; }
      for (const inv of trades) {
        if (!inv?.baseId || inv.isOpen === false || (inv.owner?.id && String(inv.owner.id) !== t.invo_user_id)) continue;
        const baseId = String(inv.baseId);
        if (!(Date.parse(String(inv.createdAt ?? '')) >= since) || snap.done.includes(baseId) || snap.pending[baseId]) continue;
        if (typeof inv.directionLong !== 'boolean') continue;
        snap.pending[baseId] = {
          portfolioId: pfId, title: cur.title, coin: normalizeCoin(String(inv.ticker ?? inv.name ?? '?')), direction: inv.directionLong ? 'long' : 'short',
          leverage: n(inv.leverage), entry: n(inv.entryPrice), firstSeen: now.toISOString(),
        };
      }
    }

    // report trades the bot still has no record of once their post had time to arrive
    for (const [baseId, pd] of Object.entries(snap.pending)) {
      const known = (await ctx.db.query(`SELECT 1 FROM source_positions WHERE base_id=$1`, [baseId])).rows[0];
      if (!known && now.getTime() - Date.parse(pd.firstSeen) < graceMs) continue;
      delete snap.pending[baseId];
      snap.done.push(baseId);
      if (known || followed.has(pd.portfolioId)) continue;
      const detail = [pd.leverage ? `${pd.leverage}x` : null, pd.entry ? `entry ${fmtPx(pd.entry)}` : null].filter(Boolean).join(', ');
      const msg = `👀 ${who} opened a ${pd.coin} ${pd.direction}${detail ? ` (${detail})` : ''} in "${pd.title}" without posting it to the Invo feed, so it was not copied. Follow that portfolio on the trader's page to copy trades like this.`;
      await ctx.events.system('unposted_trade', 'warn', msg, { traderId: t.id, portfolioId: pd.portfolioId, baseId, coin: pd.coin });
      await ctx.events.notify('unposted_trade', msg);
      alerts++;
    }
    snap.done = snap.done.slice(-300);
  }
  await ctx.state.set(STATE_KEY, next);
  if (errors.length) await ctx.events.system('unposted_watch_failed', 'warn', `Checking for unposted trades failed for ${errors.length} portfolio list(s): ${errors[0]}`);
  return { checked: traders.length, alerts, errors: errors.length };
}
