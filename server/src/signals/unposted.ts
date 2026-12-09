import type { Ctx } from '../core/context.js';
import { normalizeCoin } from '../invo/parse.js';
import { errMsg } from '../lib/util.js';

const STATE_KEY = 'unposted_trade_watch';

interface PortfolioSnap { title: string; assets: string[]; pending: Record<string, string>; alerted: string[] }
type WatchState = Record<string, Record<string, PortfolioSnap>>; // traderId → portfolioId → snapshot

/**
 * Invo sometimes notifies followers of a new trade without publishing a feed post, so the bot
 * cannot copy it (the portfolio list names the asset only: no direction, size or entry). This loop
 * compares each followed trader's open-trade assets (per portfolio, from get_users_portfolios) with
 * the source positions the feed gave us, and alerts once per asset that appears without a post.
 *
 * - First check of a trader or portfolio is a baseline: nothing already open is reported.
 * - An asset must stay unexplained for `graceSec` (a post can arrive a few seconds late).
 * - Only portfolios selected for copying are watched (all of them when no selection is made).
 * - Detection is per asset: a second unposted trade in an asset already open is not seen.
 */
export async function checkUnpostedTrades(ctx: Ctx, opts: { graceSec?: number; now?: () => Date } = {}): Promise<{ checked: number; alerts: number; errors: number }> {
  if (!ctx.invo) return { checked: 0, alerts: 0, errors: 0 };
  const graceMs = (opts.graceSec ?? 90) * 1000;
  const now = (opts.now ?? (() => new Date()))();
  const traders = (await ctx.db.query(
    `SELECT t.id, t.invo_user_id, t.username, f.copy_portfolio_ids
       FROM followed_traders f JOIN traders t ON t.id=f.trader_id
      WHERE f.status='active' AND f.copy_enabled ORDER BY t.id`)).rows;
  const prevState = (await ctx.state.get<WatchState>(STATE_KEY)) ?? {};
  const next: WatchState = {};
  let alerts = 0, errors = 0;

  for (const t of traders) {
    let portfolios: any[];
    try {
      portfolios = await ctx.invo.getUserPortfolios(t.invo_user_id);
    } catch (e) {
      errors++;
      if (prevState[t.id]) next[t.id] = prevState[t.id]; // keep what we knew; try again next time
      if (errors === 1) await ctx.events.system('unposted_watch_failed', 'warn', `Checking @${t.username ?? t.invo_user_id}'s portfolios failed: ${errMsg(e)}`);
      continue;
    }
    const prev = prevState[t.id];
    const selected: string[] | null = t.copy_portfolio_ids ?? null;
    const covered = (await ctx.db.query(
      `SELECT coin, portfolio_id FROM source_positions WHERE trader_id=$1 AND status='open'`, [t.id])).rows;
    const cur: Record<string, PortfolioSnap> = {};

    for (const pf of portfolios) {
      const pfId = pf?.id != null ? String(pf.id) : null;
      if (!pfId || (pf.ownerId && pf.ownerId !== t.invo_user_id)) continue;
      if (selected && !selected.includes(pfId)) continue;
      const title = String(pf.title ?? '').trim() || 'portfolio';
      const assets = [...new Set(((pf.openTrades?.assets ?? []) as unknown[]).map(a => normalizeCoin(String(a))).filter(Boolean))];
      const p = prev?.[pfId];
      const snap: PortfolioSnap = { title, assets, pending: {}, alerted: [] };
      cur[pfId] = snap;
      if (!p) continue; // baseline: first look at this trader or portfolio

      for (const a of assets) {
        if (p.alerted.includes(a)) { snap.alerted.push(a); continue; }
        const wasPending = p.pending[a] !== undefined;
        if (p.assets.includes(a) && !wasPending) continue; // already open last time and explained
        if (covered.some(c => c.coin === a && (c.portfolio_id === null || c.portfolio_id === pfId))) continue;
        const first = wasPending ? new Date(p.pending[a]) : now;
        if (now.getTime() - first.getTime() < graceMs) { snap.pending[a] = first.toISOString(); continue; }
        const who = t.username ? `@${t.username}` : t.invo_user_id;
        const msg = `👀 ${who} has a new ${a} trade in "${title}" that was never posted to the Invo feed, so it was not copied.`;
        await ctx.events.system('unposted_trade', 'warn', msg, { traderId: t.id, portfolioId: pfId, coin: a });
        await ctx.events.notify('unposted_trade', msg);
        snap.alerted.push(a);
        alerts++;
      }
    }
    next[t.id] = cur;
  }
  await ctx.state.set(STATE_KEY, next);
  return { checked: traders.length, alerts, errors };
}
