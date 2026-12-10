import type { Ctx } from '../core/context.js';
import { PaperExchange, type PaperLiquidation } from '../exchange/paper.js';
import { traderLabel } from '../lib/util.js';
import { positionReturn, signedPct } from './returns.js';

const fmtPx = (x: number) => new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 }).format(x);

/**
 * Paper mode only: liquidate paper positions whose price reached Hyperliquid's liquidation price,
 * and close the copies that held them in the same transaction (so the paper exchange and the
 * copies can never disagree). The loss is shared between copies of that coin by size.
 * Returns the number of liquidated coins.
 */
export async function checkPaperLiquidations(ctx: Ctx): Promise<number> {
  const paper = ctx.exchanges.paper;
  if (!(paper instanceof PaperExchange)) return 0;
  const closed: { positionId: string; traderId: string; direction: string; size: number; pnl: number; fee: number; margin: number; l: PaperLiquidation }[] = [];
  const liqs = await paper.liquidate(async (c, l) => {
    const copies = (await c.query(
      `SELECT id, trader_id, direction, size FROM positions
        WHERE mode='paper' AND coin=$1 AND status IN ('opening','open','closing','needs_review') FOR UPDATE`, [l.coin])).rows;
    const total = Math.abs(l.szi);
    for (const p of copies) {
      const size = Number(p.size);
      const share = total > 0 ? Math.min(1, size / total) : 0;
      const pnl = l.closedPnl * share, fee = l.fee * share;
      await c.query(
        `UPDATE positions SET status='closed', closed_at=now(), size=0, close_reason='liquidated',
           realized_pnl = realized_pnl + $2, fees = fees + $3 WHERE id=$1`, [p.id, pnl, fee]);
      await c.query(
        `INSERT INTO position_updates(position_id, kind, size_before, size_after, price, realized_pnl, fee, note)
         VALUES ($1,'liquidation',$2,0,$3,$4,$5,$6)`,
        [p.id, size, l.fillPx, pnl, fee,
          `simulated liquidation: price ${fmtPx(l.markPx)} reached the liquidation price ${fmtPx(l.liquidationPx)} (${l.leverage}x, ${l.coin} max ${l.maxLeverage}x)`]);
      closed.push({ positionId: p.id, traderId: p.trader_id, direction: p.direction, size, pnl, fee, margin: l.margin * share, l });
    }
  });
  for (const x of closed) {
    const t = (await ctx.db.query('SELECT username, invo_user_id FROM traders WHERE id=$1', [x.traderId])).rows[0];
    const lost = -(x.pnl - x.fee);
    const ret = await positionReturn(ctx.db, x.positionId);
    const msg = `💥 LIQUIDATED (paper): your copy of ${traderLabel(t?.username, t?.invo_user_id)}: ${x.direction.toUpperCase()} ${x.l.coin} ${x.l.leverage}x`
      + ` — price ${fmtPx(x.l.markPx)} reached the liquidation price ${fmtPx(x.l.liquidationPx)}.`
      + ` Lost $${lost.toFixed(2)} of its $${x.margin.toFixed(2)} margin`
      + (ret?.returnPct != null ? `; return ${signedPct(ret.returnPct)} including all fees.` : '.');
    await ctx.events.system('paper_liquidation', 'warn', msg, { positionId: x.positionId, ...x.l });
    await ctx.events.notify('position_closed', msg);
  }
  return liqs.length;
}
