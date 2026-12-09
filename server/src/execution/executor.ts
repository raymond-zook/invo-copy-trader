import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { n, withTx } from '../db/pool.js';
import { formatSize, slippagePrice } from '../hyperliquid/precision.js';
import { errMsg, roundTo } from '../lib/util.js';
import { type Ctx, exchangeFor } from '../core/context.js';
import type { OrderResult, TradingMode } from '../exchange/types.js';

export type OrderPurpose = 'open' | 'increase' | 'reduce' | 'close' | 'manual_close' | 'emergency_close';

export interface OrderIntent {
  mode: TradingMode;
  positionId: string;
  signalId: number | null;
  purpose: OrderPurpose;
  coin: string;
  isBuy: boolean;
  /** absolute size in coin units, already on the lot grid */
  size: number;
  reduceOnly: boolean;
  leverage: number | null;
  /** for limit_ioc_source on entries: never pay worse than this ± slippage */
  sourcePrice: number | null;
  /** entries stop retrying after this time (stale) */
  retryDeadline?: Date | null;
}

export interface ExecutionOutcome {
  requested: number;
  filled: number;
  avgPx: number | null;
  fees: number;
  status: 'filled' | 'partial' | 'none' | 'unknown';
  orderIds: string[];
  errors: string[];
}

export class DuplicateInflightError extends Error {}

export function newCloid(): string {
  return `0x${randomBytes(16).toString('hex')}`;
}

const REDUCE: OrderPurpose[] = ['reduce', 'close', 'manual_close', 'emergency_close'];
export const isReducing = (p: OrderPurpose) => REDUCE.includes(p);

/**
 * Order execution with these guarantees:
 *  - the order row (with its cloid) is committed BEFORE the exchange call;
 *  - an ambiguous submission is resolved by querying the exchange by cloid — never resubmitted blind;
 *  - only the UNFILLED remainder of a definitively-finished order is retried;
 *  - fills are applied to the position in the same transaction that finalises the order.
 */
export class Executor {
  constructor(private ctx: Ctx) {}

  async execute(intent: OrderIntent): Promise<ExecutionOutcome> {
    const exec = (await this.ctx.settings.getAll()).execution;
    const ex = exchangeFor(this.ctx, intent.mode);
    const asset = await ex.getAsset(intent.coin);
    const lot = 10 ** -asset.szDecimals;
    const out: ExecutionOutcome = { requested: intent.size, filled: 0, avgPx: null, fees: 0, status: 'none', orderIds: [], errors: [] };
    let remaining = roundTo(intent.size, asset.szDecimals, 'round');
    let parent: string | null = null;

    for (let attempt = 1; attempt <= exec.maxRetries + 1 && remaining >= lot / 2; attempt++) {
      if (attempt > 1) {
        if (!isReducing(intent.purpose) && intent.retryDeadline && this.ctx.now() > intent.retryDeadline) {
          out.errors.push('retry window expired (signal stale)');
          break;
        }
        await this.ctx.sleep(exec.retryDelayMs);
      }
      const mids = await ex.getMids();
      const mid = mids[intent.coin];
      if (!mid) { out.errors.push(`no mid price for ${intent.coin}`); break; }
      if (!isReducing(intent.purpose) && remaining * mid < exec.minTradeUsd && attempt > 1) {
        out.errors.push(`remaining ${remaining} below minimum trade size; not retried`);
        break;
      }
      const slip = exec.maxSlippagePct / 100;
      const base = exec.orderType === 'limit_ioc_source' && !isReducing(intent.purpose) && intent.sourcePrice ? intent.sourcePrice : mid;
      const limitPx = slippagePrice(base, intent.isBuy, slip, asset.szDecimals);
      const sizeStr = formatSize(remaining, asset.szDecimals, 'round');
      const cloid = newCloid();

      let orderId: string;
      try {
        orderId = (await this.ctx.db.query(
          `INSERT INTO orders(cloid, mode, position_id, signal_id, purpose, coin, side, size, limit_price, reduce_only, leverage, status, attempt, parent_order_id, request, submitted_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'submitting',$12,$13,$14,now()) RETURNING id`,
          [cloid, intent.mode, intent.positionId, intent.signalId, intent.purpose, intent.coin, intent.isBuy ? 'buy' : 'sell',
            sizeStr, limitPx, intent.reduceOnly, intent.leverage, attempt, parent,
            JSON.stringify({ coin: intent.coin, isBuy: intent.isBuy, size: sizeStr, limitPx, reduceOnly: intent.reduceOnly, tif: 'Ioc', cloid, mid, builderFee: exec.invoRecordPositions })],
        )).rows[0].id;
      } catch (e: any) {
        if (e?.code === '23505' && String(e?.constraint ?? '').includes('inflight_close')) {
          throw new DuplicateInflightError('a reduce/close order for this position is already in flight');
        }
        throw e;
      }
      out.orderIds.push(orderId);
      parent = orderId;

      let res: OrderResult;
      try {
        // Invo's builder fee is paid only while copies are reported to Invo (same switch)
        res = await ex.placeOrder({ coin: intent.coin, isBuy: intent.isBuy, size: sizeStr, limitPx, reduceOnly: intent.reduceOnly, tif: 'Ioc', cloid, builderFee: exec.invoRecordPositions });
      } catch (e) {
        res = { outcome: 'unknown', filledSize: 0, avgPx: null, oid: null, error: errMsg(e), ambiguous: true, raw: null };
      }
      if (res.sent) {
        await this.ctx.db.query('UPDATE orders SET hl_action=$2, hl_nonce=$3 WHERE id=$1', [orderId, JSON.stringify(res.sent.action), res.sent.nonce]);
      }
      if (res.outcome === 'unknown') {
        await this.ctx.db.query(`UPDATE orders SET status='unknown', error=$2 WHERE id=$1`, [orderId, res.error]);
        res = await this.resolveUnknown(intent.mode, cloid, Number(sizeStr), exec.executionTimeoutSec * 1000);
      }
      const applied = await this.finalizeOrder(orderId, res);
      if (applied.filled > 0) {
        out.avgPx = out.avgPx === null ? applied.avgPx : (out.avgPx * out.filled + applied.avgPx! * applied.filled) / (out.filled + applied.filled);
        out.filled = roundTo(out.filled + applied.filled, asset.szDecimals, 'round');
        out.fees += applied.fee;
      }
      if (res.error) out.errors.push(res.error);
      if (res.outcome === 'unknown') { out.status = 'unknown'; return out; } // never continue past an unresolved order
      if (res.outcome === 'resting') {
        // IOC should never rest; cancel defensively and stop.
        try { await ex.cancelByCloid(intent.coin, cloid); } catch (e) { out.errors.push(`cancel failed: ${errMsg(e)}`); }
        break;
      }
      remaining = roundTo(remaining - applied.filled, asset.szDecimals, 'round');
      if (res.outcome === 'rejected' && /reduce only|insufficient margin|invalid|leverage|asset/i.test(res.error ?? '')) break; // non-transient
      if (isReducing(intent.purpose)) {
        // never reduce past the live position: re-read before retrying the remainder
        const acct = await ex.getAccount();
        const p = acct.positions.find(x => x.coin === intent.coin);
        if (!p || Math.abs(p.szi) < lot / 2) break;
        remaining = Math.min(remaining, Math.abs(p.szi));
      }
    }
    out.status = out.filled <= 0 ? 'none' : out.filled + lot / 2 >= intent.size ? 'filled' : 'partial';
    return out;
  }

  /** Poll the exchange by cloid until the order's fate is known or the timeout passes. */
  async resolveUnknown(mode: TradingMode, cloid: string, size: number, timeoutMs: number): Promise<OrderResult> {
    const ex = exchangeFor(this.ctx, mode);
    const deadline = Date.now() + timeoutMs;
    let last: unknown = null;
    while (Date.now() < deadline) {
      try {
        const st = await ex.queryOrderByCloid(cloid);
        last = st.raw;
        if (st.found && st.state !== 'open') {
          const partial = st.filledSize + 1e-12 < size;
          return {
            outcome: st.filledSize > 0 ? (partial ? 'partially_filled' : 'filled') : 'rejected',
            filledSize: st.filledSize, avgPx: st.avgPx, oid: st.oid, error: st.filledSize > 0 ? null : `order ${st.state}`, ambiguous: false, raw: st.raw,
          };
        }
        if (st.found && st.state === 'open') {
          return { outcome: 'resting', filledSize: 0, avgPx: null, oid: st.oid, error: null, ambiguous: false, raw: st.raw };
        }
      } catch { /* keep polling */ }
      await this.ctx.sleep(1000);
    }
    // After the timeout an IOC order that the exchange still doesn't know was not placed.
    // We still return 'unknown' and leave the order flagged so recovery re-checks it later
    // before any further action on this position.
    return { outcome: 'unknown', filledSize: 0, avgPx: null, oid: null, error: 'order status unknown after timeout', ambiguous: true, raw: last };
  }

  /**
   * Finalise an order row and apply its fill to the position atomically. Idempotent:
   * only an order still in an in-flight state is finalised.
   */
  async finalizeOrder(orderId: string, res: OrderResult): Promise<{ filled: number; avgPx: number | null; fee: number }> {
    const order = (await this.ctx.db.query('SELECT * FROM orders WHERE id=$1', [orderId])).rows[0];
    const ex = exchangeFor(this.ctx, order.mode);
    let fee = 0;
    let fills: Awaited<ReturnType<typeof ex.fillsForOrder>> = [];
    if (res.filledSize > 0 && res.oid) {
      try {
        fills = await ex.fillsForOrder(res.oid, new Date(order.created_at).getTime() - 60_000);
        fee = fills.reduce((s, f) => s + f.fee, 0);
        if (res.avgPx === null && fills.length) {
          const sz = fills.reduce((s, f) => s + f.size, 0);
          res.avgPx = fills.reduce((s, f) => s + f.size * f.price, 0) / sz;
        }
      } catch { /* fees unknown; fill still applied */ }
    }
    const status = res.outcome === 'unknown' ? 'unknown' : res.outcome === 'filled' ? 'filled' : res.outcome === 'partially_filled' ? 'partially_filled'
      : res.outcome === 'resting' ? 'resting' : 'rejected';
    await withTx(this.ctx.db, async c => {
      const cur = (await c.query('SELECT status FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
      if (!['pending', 'submitting', 'unknown', 'resting'].includes(cur.status)) return; // already final
      await c.query(
        `UPDATE orders SET status=$2, exchange_oid=$3, filled_size=$4, avg_fill_price=$5, fee=$6, error=$7, response=$8,
           completed_at = CASE WHEN $2 IN ('unknown','resting') THEN NULL ELSE now() END WHERE id=$1`,
        [orderId, status, res.oid, res.filledSize, res.avgPx, fills.length ? fee : null, res.error, JSON.stringify(res.raw ?? null)],
      );
      for (const f of fills) {
        await c.query(`INSERT INTO fills(order_id, exchange_tid, coin, side, size, price, fee, closed_pnl, filled_at, raw)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
          [orderId, f.tid, f.coin, f.side, f.size, f.price, f.fee, f.closedPnl, f.time, JSON.stringify(f.raw)]);
      }
      if (res.filledSize > 0 && order.position_id && res.avgPx) {
        await applyFill(c, order.position_id, order.purpose, res.filledSize, res.avgPx, fee, orderId, order.signal_id);
      }
    });
    return { filled: res.filledSize, avgPx: res.avgPx, fee };
  }
}

/** Apply a fill to a copied position (VWAP entry on adds, realised P&L on reductions). */
export async function applyFill(c: pg.PoolClient, positionId: string, purpose: string, filled: number, px: number, fee: number, orderId: string, signalId: number | null) {
  const p = (await c.query('SELECT * FROM positions WHERE id=$1 FOR UPDATE', [positionId])).rows[0];
  const size = n(p.size)!, entry = n(p.entry_price);
  const sign = p.direction === 'long' ? 1 : -1;
  if (purpose === 'open' || purpose === 'increase') {
    const newSize = roundTo(size + filled, 10, 'round');
    const newEntry = entry === null || size === 0 ? px : (size * entry + filled * px) / newSize;
    await c.query(`UPDATE positions SET size=$2, entry_price=$3, fees=fees+$4, status=CASE WHEN status IN ('opening') THEN 'open' ELSE status END, last_synced_at=now() WHERE id=$1`,
      [positionId, newSize, newEntry, fee]);
    await c.query(`INSERT INTO position_updates(position_id, signal_id, order_id, kind, size_before, size_after, price, fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [positionId, signalId, orderId, purpose, size, newSize, px, fee]);
  } else {
    const closing = Math.min(filled, size);
    const pnl = entry === null ? 0 : sign * closing * (px - entry);
    const newSize = Math.max(0, roundTo(size - closing, 10, 'round'));
    const closed = newSize <= 1e-12;
    await c.query(`UPDATE positions SET size=$2, realized_pnl=realized_pnl+$3, fees=fees+$4,
        status=CASE WHEN $5 THEN 'closed' ELSE status END, closed_at=CASE WHEN $5 THEN now() ELSE closed_at END,
        close_reason=CASE WHEN $5 THEN $6 ELSE close_reason END, last_synced_at=now() WHERE id=$1`,
      [positionId, newSize, pnl, fee, closed, purpose]);
    await c.query(`INSERT INTO position_updates(position_id, signal_id, order_id, kind, size_before, size_after, price, realized_pnl, fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [positionId, signalId, orderId, closed ? (purpose === 'reduce' ? 'close' : purpose) : 'reduce', size, newSize, px, pnl, fee]);
  }
}
