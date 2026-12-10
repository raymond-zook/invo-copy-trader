import { exchangeFor, type Ctx } from '../core/context.js';
import { traderLabel } from '../lib/util.js';
import { signedPct, signedUsd } from './returns.js';

export const LIQ_WATCH_STATE = 'liquidation_watch';
type Level = 0 | 1 | 2;
/** alerted coins, by `${mode}:${coin}:${side}` */
export type LiqWatchState = Record<string, { level: 1 | 2; at: string; distancePct: number }>;

const fmtPx = (x: number) => new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 }).format(x);

/** How far the price is from the liquidation price, as % of the price (0 or less = at or past it). */
export function liquidationDistancePct(side: 'long' | 'short', price: number, liquidationPx: number): number {
  return ((side === 'long' ? price - liquidationPx : liquidationPx - price) / price) * 100;
}

/**
 * Alert level for a distance: 1 within the threshold, 2 within a third of it. An alert is sent when
 * the level rises. A level is kept until the price is well clear (more than 1.5× the threshold away),
 * so a price hovering around the line alerts once, and a second alert comes only if it gets much closer.
 */
export function nextLevel(distancePct: number, thresholdPct: number, prev: Level): { level: Level; alert: boolean } {
  const now: Level = distancePct <= thresholdPct / 3 ? 2 : distancePct <= thresholdPct ? 1 : 0;
  if (now > prev) return { level: now, alert: true };
  if (now === 0 && distancePct > thresholdPct * 1.5) return { level: 0, alert: false };
  return { level: prev, alert: false };
}

/**
 * Warn (Telegram 'liquidation_warning' + system event) when a copied position's price comes within
 * the configured % of its liquidation price (Settings → Notifications). Hyperliquid holds one position
 * per coin, shared by every copy of that coin, so the check is per coin and names each trader copied.
 * Positions on the account that are not copies are not watched. Returns the number of alerts sent.
 */
export async function checkLiquidationDistance(ctx: Ctx): Promise<number> {
  const st = await ctx.settings.getAll();
  const mode = st.trading.mode;
  const threshold = st.notifications.liquidationWarningPct;
  const state = (await ctx.state.get<LiqWatchState>(LIQ_WATCH_STATE)) ?? {};
  const copies = (await ctx.db.query(
    `SELECT p.coin, p.direction, t.username, t.invo_user_id FROM positions p JOIN traders t ON t.id=p.trader_id
      WHERE p.mode=$1 AND p.status IN ('opening','open','closing','needs_review')`, [mode])).rows;
  if (!copies.length) {
    if (Object.keys(state).length) await ctx.state.set(LIQ_WATCH_STATE, {});
    return 0;
  }
  const ex = exchangeFor(ctx, mode);
  const [acct, mids] = await Promise.all([ex.getAccount(), ex.getMids()]);
  const next: LiqWatchState = {};
  let sent = 0;
  for (const p of acct.positions) {
    if (!p.szi || !p.liquidationPx || !(p.liquidationPx > 0)) continue;
    const side = p.szi > 0 ? 'long' : 'short';
    const holders = copies.filter(c => c.coin === p.coin && c.direction === side);
    if (!holders.length) continue;
    const price = mids[p.coin] ?? (p.positionValue > 0 ? p.positionValue / Math.abs(p.szi) : 0);
    if (!(price > 0)) continue;
    const key = `${mode}:${p.coin}:${side}`;
    const prev = state[key];
    const dist = liquidationDistancePct(side, price, p.liquidationPx);
    const { level, alert } = nextLevel(dist, threshold, prev?.level ?? 0);
    if (level === 0) continue;
    if (!alert && prev) { next[key] = prev; continue; }
    next[key] = { level, at: new Date().toISOString(), distancePct: dist };
    const names = [...new Set(holders.map(h => traderLabel(h.username, h.invo_user_id)))].join(', ');
    const roe = p.marginUsed > 0 ? ` (${signedPct((p.unrealizedPnl / p.marginUsed) * 100, 1)} of its $${p.marginUsed.toFixed(2)} margin)` : '';
    const msg = `${level === 2 ? '🚨 Very close to liquidation' : '⚠️ Near liquidation'}${mode === 'paper' ? ' (paper)' : ''}: `
      + `${side.toUpperCase()} ${p.coin}${p.leverage ? ` ${p.leverage}x` : ''} is ${Math.max(0, dist).toFixed(2)}% from its liquidation price`
      + ` — price ${fmtPx(price)}, liquidation ${fmtPx(p.liquidationPx)}. Unrealised P&L ${signedUsd(p.unrealizedPnl)}${roe}.`
      + ` Your ${holders.length === 1 ? 'copy' : 'copies'} of ${names}.`;
    await ctx.events.system('liquidation_warning', level === 2 ? 'error' : 'warn', msg,
      { mode, coin: p.coin, side, price, liquidationPx: p.liquidationPx, distancePct: dist, level });
    await ctx.events.notify('liquidation_warning', msg);
    sent++;
  }
  await ctx.state.set(LIQ_WATCH_STATE, next);
  return sent;
}
