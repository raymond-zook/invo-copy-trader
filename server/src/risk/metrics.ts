import type pg from 'pg';
import { n } from '../db/pool.js';
import type { TradingMode } from '../exchange/types.js';
import type { PositionRow } from '../positions/manager.js';

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Realised P&L net of fees for copied positions since `since`. */
export async function realizedSince(db: pg.Pool | pg.PoolClient, mode: TradingMode, since: Date | null): Promise<number> {
  const r = await db.query(
    `SELECT COALESCE(SUM(COALESCE(u.realized_pnl,0) - COALESCE(u.fee,0)),0) AS v
       FROM position_updates u JOIN positions p ON p.id=u.position_id
      WHERE p.mode=$1 AND ($2::timestamptz IS NULL OR u.created_at >= $2)`, [mode, since]);
  return n(r.rows[0].v) ?? 0;
}

export function unrealizedOf(positions: PositionRow[], mids: Record<string, number>): number {
  let u = 0;
  for (const p of positions) {
    if (!p.entry_price || p.size <= 0) continue;
    const m = mids[p.coin];
    if (!m) continue;
    u += (p.direction === 'long' ? 1 : -1) * p.size * (m - p.entry_price);
  }
  return u;
}

/** Daily P&L used by the daily-loss limit: today's realised (net of fees) + current unrealised of open copies. */
export async function dailyPnl(db: pg.Pool, mode: TradingMode, positions: PositionRow[], mids: Record<string, number>, now: Date): Promise<number> {
  return (await realizedSince(db, mode, startOfUtcDay(now))) + unrealizedOf(positions, mids);
}

export async function peakEquity(db: pg.Pool, mode: TradingMode, resetAt: string | null): Promise<number | null> {
  const r = await db.query(`SELECT MAX(equity) AS m FROM equity_snapshots WHERE mode=$1 AND ($2::timestamptz IS NULL OR created_at >= $2)`, [mode, resetAt]);
  return n(r.rows[0].m);
}
