import type pg from 'pg';
import { n } from '../db/pool.js';
import { type Ctx, exchangeFor } from '../core/context.js';
import { DuplicateInflightError, type ExecutionOutcome, Executor, type OrderPurpose } from '../execution/executor.js';
import type { AccountState, TradingMode } from '../exchange/types.js';
import { roundTo } from '../lib/util.js';

export const ACTIVE_STATUSES = ['opening', 'open', 'closing', 'needs_review'] as const;

export interface PositionRow {
  id: string; mode: TradingMode; source_position_id: string; trader_id: string; coin: string; direction: 'long' | 'short';
  status: string; size: number; entry_price: number | null; leverage: number | null; size_ratio: number | null;
  realized_pnl: number; fees: number; management: string; invo_base_short_id: string | null; opened_at: Date;
}

export function mapPosition(r: any): PositionRow {
  return { ...r, size: n(r.size)!, entry_price: n(r.entry_price), leverage: n(r.leverage), size_ratio: n(r.size_ratio), realized_pnl: n(r.realized_pnl)!, fees: n(r.fees)! };
}

export async function activePositions(db: pg.Pool | pg.PoolClient, mode?: TradingMode): Promise<PositionRow[]> {
  const rows = (await db.query(
    `SELECT * FROM positions WHERE status IN ('opening','open','closing','needs_review') ${mode ? 'AND mode=$1' : ''} ORDER BY opened_at`,
    mode ? [mode] : [])).rows;
  return rows.map(mapPosition);
}

export interface Exposure {
  total: number; byCoin: Record<string, number>; byTrader: Record<string, number>; openCount: number;
  /** open copies per trader (counted like openCount) */
  byTraderCount: Record<string, number>;
}

export function computeExposure(positions: PositionRow[], mids: Record<string, number>): Exposure {
  const e: Exposure = { total: 0, byCoin: {}, byTrader: {}, openCount: 0, byTraderCount: {} };
  for (const p of positions) {
    if (p.size <= 0 && p.status !== 'opening') continue;
    const v = p.size * (mids[p.coin] ?? p.entry_price ?? 0);
    e.total += v;
    e.byCoin[p.coin] = (e.byCoin[p.coin] ?? 0) + v;
    e.byTrader[p.trader_id] = (e.byTrader[p.trader_id] ?? 0) + v;
    e.byTraderCount[p.trader_id] = (e.byTraderCount[p.trader_id] ?? 0) + 1;
    e.openCount++;
  }
  return e;
}

export type CloseResult =
  | { ok: true; outcome: ExecutionOutcome }
  | { ok: false; reason: string; halt: boolean; externallyClosed?: boolean };

/**
 * Safe close/reduce of a copied position. Guarantees a closing order can never increase
 * or reverse exposure:
 *  1. reads the LIVE exchange position for the coin;
 *  2. refuses if the exchange has no position or its sign differs from the copy's direction;
 *  3. caps size at min(requested, our recorded size, |exchange size|);
 *  4. side is derived from the actual exchange sign; order is reduce_only=true;
 *  5. a DB unique index allows only one in-flight reduce-only order per position.
 */
export async function closeOrReduce(ctx: Ctx, pos: PositionRow, requested: number | 'all', purpose: OrderPurpose, signalId: number | null): Promise<CloseResult> {
  const ex = exchangeFor(ctx, pos.mode);
  const asset = await ex.getAsset(pos.coin);
  const lot = 10 ** -asset.szDecimals;
  let acct: AccountState;
  try {
    acct = await ex.getAccount();
  } catch (e) {
    return { ok: false, reason: `cannot read exchange position: ${(e as Error).message}`, halt: false };
  }
  const xp = acct.positions.find(p => p.coin === pos.coin);
  const expectedSign = pos.direction === 'long' ? 1 : -1;
  if (!xp || Math.abs(xp.szi) < lot / 2) {
    return { ok: false, reason: `no ${pos.coin} position on exchange — copied position appears closed externally (liquidation or manual close)`, halt: false, externallyClosed: true };
  }
  if (Math.sign(xp.szi) !== expectedSign) {
    return { ok: false, reason: `exchange ${pos.coin} position is ${xp.szi > 0 ? 'LONG' : 'SHORT'} but copy is ${pos.direction.toUpperCase()} — refusing to send a close that could reverse it`, halt: true };
  }
  const want = requested === 'all' ? pos.size : Math.min(requested, pos.size);
  const size = roundTo(Math.min(want, Math.abs(xp.szi)), asset.szDecimals, 'round');
  if (size < lot / 2) return { ok: false, reason: 'nothing to close (size rounds to zero)', halt: false };
  const isBuy = xp.szi < 0; // close a short by buying, a long by selling — from ACTUAL sign
  await ctx.db.query(`UPDATE positions SET status='closing' WHERE id=$1 AND status IN ('open','needs_review') AND $2`, [pos.id, requested === 'all']);
  try {
    const outcome = await new Executor(ctx).execute({
      mode: pos.mode, positionId: pos.id, signalId, purpose, coin: pos.coin, isBuy, size,
      reduceOnly: true, leverage: null, sourcePrice: null,
    });
    // if a full close did not complete, the position goes back to 'open' (or review) with its remaining size
    const after = (await ctx.db.query('SELECT status, size FROM positions WHERE id=$1', [pos.id])).rows[0];
    if (after.status === 'closing') {
      await ctx.db.query(`UPDATE positions SET status=$2 WHERE id=$1`, [pos.id, outcome.status === 'unknown' ? 'needs_review' : 'open']);
    }
    return { ok: true, outcome };
  } catch (e) {
    if (e instanceof DuplicateInflightError) return { ok: false, reason: e.message, halt: false };
    await ctx.db.query(`UPDATE positions SET status='open' WHERE id=$1 AND status='closing'`, [pos.id]);
    throw e;
  }
}

/** Mark a copy closed because the exchange no longer holds it (liquidated / closed outside the app). */
export async function markClosedExternally(db: pg.Pool, pos: PositionRow, note: string) {
  await db.query(`UPDATE positions SET status='closed', closed_at=now(), close_reason='closed_externally', size=0 WHERE id=$1`, [pos.id]);
  await db.query(`INSERT INTO position_updates(position_id, kind, size_before, size_after, note) VALUES ($1,'reconcile_adjust',$2,0,$3)`,
    [pos.id, pos.size, note]);
}
