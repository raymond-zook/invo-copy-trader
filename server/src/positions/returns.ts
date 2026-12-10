import type pg from 'pg';

/**
 * Per copied position (aliased `p`), the value and size bought (open and increase fills) and sold
 * (every priced exit: reduce, close, manual or emergency close, liquidation). Use as
 * `CROSS JOIN LATERAL (${FILL_TOTALS_SQL}) ft`.
 */
export const FILL_TOTALS_SQL = `SELECT
    COALESCE(sum((u.size_after - u.size_before) * u.price) FILTER (WHERE u.kind IN ('open','increase') AND u.size_after > u.size_before), 0) AS bought_value,
    COALESCE(sum(u.size_after - u.size_before) FILTER (WHERE u.kind IN ('open','increase') AND u.size_after > u.size_before), 0) AS bought_size,
    COALESCE(sum((u.size_before - u.size_after) * u.price) FILTER (WHERE u.kind NOT IN ('open','increase') AND u.size_before > u.size_after), 0) AS sold_value,
    COALESCE(sum(u.size_before - u.size_after) FILTER (WHERE u.kind NOT IN ('open','increase') AND u.size_before > u.size_after), 0) AS sold_size
  FROM position_updates u WHERE u.position_id = p.id AND u.price IS NOT NULL`;

export interface FillTotals { bought_value: unknown; bought_size: unknown; sold_value: unknown; sold_size: unknown }

export interface CopyReturn {
  /** realised P&L after all fees, $ */
  net: number;
  /** margin put up: entry value of everything bought ÷ leverage, $ (a copy that was added to counts all of it) */
  margin: number | null;
  /** net ÷ margin, % */
  returnPct: number | null;
  /** average exit price vs average entry price, in the copy's direction (positive = in its favour), %, before fees */
  movePct: number | null;
  /** fees paid ÷ entry value, % */
  feesPct: number | null;
  avgEntry: number | null;
  avgExit: number | null;
}

const num = (x: unknown) => { const v = Number(x ?? 0); return Number.isFinite(v) ? v : 0; };

export function copyReturn(p: { direction: string; leverage: unknown; realized_pnl: unknown; fees: unknown } & FillTotals): CopyReturn {
  const fees = num(p.fees);
  const net = num(p.realized_pnl) - fees;
  const bv = num(p.bought_value), bs = num(p.bought_size), sv = num(p.sold_value), ss = num(p.sold_size);
  const lev = Math.max(1, num(p.leverage) || 1);
  const margin = bv > 0 ? bv / lev : null;
  const avgEntry = bs > 0 ? bv / bs : null;
  const avgExit = ss > 0 ? sv / ss : null;
  const side = p.direction === 'short' ? -1 : 1;
  return {
    net, margin,
    returnPct: margin ? (net / margin) * 100 : null,
    movePct: avgEntry && avgExit ? (side * (avgExit - avgEntry) / avgEntry) * 100 : null,
    feesPct: bv > 0 ? (fees / bv) * 100 : null,
    avgEntry, avgExit,
  };
}

/** The return of one copied position (null if it does not exist). */
export async function positionReturn(db: Pick<pg.Pool, 'query'>, positionId: string): Promise<CopyReturn | null> {
  const r = (await db.query(
    `SELECT p.direction, p.leverage, p.realized_pnl, p.fees, ft.* FROM positions p CROSS JOIN LATERAL (${FILL_TOTALS_SQL}) ft WHERE p.id=$1`,
    [positionId])).rows[0];
  return r ? copyReturn(r) : null;
}

/** +4.21% / −0.30% (true minus sign) */
export function signedPct(x: number, digits = 2): string {
  const v = Number(x.toFixed(digits));
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}%`;
}

/** +$1.23 / −$0.45 */
export function signedUsd(x: number): string {
  const v = Number(x.toFixed(2));
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toFixed(2)}`;
}

/**
 * The return part of a close alert, e.g. "return +6.15% on its $20.00 margin (net +$1.23 after fees;
 * price moved 0.62% in its favour, 10x)". Null when the copy has no priced fills to measure.
 */
export function describeReturn(r: CopyReturn, leverage: number | null): string | null {
  if (r.returnPct === null || r.margin === null) return null;
  const move = r.movePct === null ? ''
    : `; price moved ${Math.abs(r.movePct).toFixed(2)}% ${r.movePct >= 0 ? 'in its favour' : 'against it'}${leverage ? `, ${Number(leverage.toFixed(1))}x` : ''}`;
  return `return ${signedPct(r.returnPct)} on its $${r.margin.toFixed(2)} margin (net ${signedUsd(r.net)} after fees${move})`;
}
