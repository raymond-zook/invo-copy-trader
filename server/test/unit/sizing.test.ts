import { describe, expect, it } from 'vitest';
import { fitWithinTraderLimit, sizeAdjustment, sizeNewPosition, type SizingParams } from '../../src/copy/sizing.js';

const P: SizingParams = { mode: 'fixed_usd', fixedUsd: 50, pctAccount: 10, multiplier: 2, proportionalPct: 100, maxPositionUsd: 500, sizeOverCapPolicy: 'reject', minTradeUsd: 11 };
const noSrc = { size: null, sizeBefore: null, equity: null };

const TIERS = { openPositions: 4, winRatePct: 85, highPct: 20, lowPct: 10, busyPct: 25, busyLowPct: 10, base: 'account_value' as const, busyBase: 'free_cash' as const };
const T: SizingParams = { ...P, mode: 'tiered', tiers: TIERS, maxPositionUsd: 10_000 };

describe('tiered sizing (% by open positions and win rate)', () => {
  /** equity = account value; openValue = value of the open positions (what is left = the difference) */
  const size = (open: number, winRate: number | null, equity = 1000, openValue = 0, p: SizingParams = T) =>
    sizeNewPosition(p, noSrc, 5000, 100, 4, null, { equity, openValue, openPositions: open, winRate });
  it('fewer than 4 open: 20% of the whole balance for a win rate of 85% or more, 10% below', () => {
    expect(size(0, 90)).toMatchObject({ ok: true, notional: 200 });
    expect(size(3, 85, 1000, 600)).toMatchObject({ ok: true, notional: 200 }); // the whole balance even with $600 open; 85 counts as meeting it
    expect(size(3, 84.99, 1000, 600)).toMatchObject({ ok: true, notional: 100 });
  });
  it('4 or more open: 25% of what is left for a win rate of 85% or more, 10% of what is left below', () => {
    const hi = size(4, 97, 1000, 800); // $200 left
    expect(hi.ok && hi.notional).toBeCloseTo(50, 6);
    const lo = size(9, 60, 1000, 590); // $410 left
    expect(lo.ok && lo.notional).toBeCloseTo(41, 6);
  });
  it('the first four at 20% of the whole balance each, then 25% of what is left', () => {
    let openValue = 0; const got: number[] = [];
    for (let i = 0; i < 6; i++) { const r = size(i, 90, 1000, openValue); if (!r.ok) throw new Error(r.reason); got.push(r.notional); openValue += r.notional; }
    expect(got.map(x => Math.round(x * 100) / 100)).toEqual([200, 200, 200, 200, 50, 37.5]);
  });
  it('each row can use either base', () => {
    const p = { ...T, tiers: { ...TIERS, base: 'free_cash' as const, busyBase: 'account_value' as const } };
    expect(size(1, 90, 1000, 200, p)).toMatchObject({ ok: true, notional: 160 }); // 20% of the $800 left
    expect(size(5, 90, 1000, 800, p)).toMatchObject({ ok: true, notional: 250 }); // 25% of the whole $1000
  });
  it('an unknown win rate counts as below the threshold', () => {
    const r = size(1, null);
    expect(r).toMatchObject({ ok: true, notional: 100 });
    expect(r.steps.find(x => x.step === 'trader_win_rate')?.note).toBe('unknown: counts as below 85%');
  });
  it('every number is configurable', () => {
    const p = { ...T, tiers: { ...TIERS, openPositions: 2, winRatePct: 70, highPct: 30, lowPct: 5, busyPct: 12, busyLowPct: 3 } };
    expect(size(1, 75, 1000, 0, p)).toMatchObject({ notional: 300 });
    expect(size(1, 65, 1000, 0, p)).toMatchObject({ notional: 50 });
    expect(size(2, 75, 1000, 0, p)).toMatchObject({ notional: 120 });
    expect(size(2, 65, 1000, 0, p)).toMatchObject({ notional: 30 });
  });
  it('max position size and the minimum trade size still apply', () => {
    expect(size(0, 90, 1000, 0, { ...T, maxPositionUsd: 150 })).toMatchObject({ ok: false, reason: 'computed notional $200.00 exceeds max position size $150' });
    expect(size(0, 90, 1000, 0, { ...T, maxPositionUsd: 150, sizeOverCapPolicy: 'cap' })).toMatchObject({ ok: true, notional: 150 });
    expect(size(0, 90, 50)).toMatchObject({ ok: false }); // 20% of $50 = $10 < $11 minimum
  });
  it('refuses when nothing is left (what-is-left rows), without an account value, or without its inputs', () => {
    expect(size(4, 90, 1000, 1000)).toMatchObject({ ok: false, reason: 'no free cash left: open positions ($1000.00) already use the whole account value ($1000.00)' });
    expect(size(0, 90, 1000, 1000)).toMatchObject({ ok: true, notional: 200 }); // a whole-balance row still sizes
    expect(size(0, 90, 0, 0)).toMatchObject({ ok: false, reason: 'account value unavailable or zero' });
    expect(sizeNewPosition(T, noSrc, 5000, 100, 4, null)).toMatchObject({ ok: false });
    expect(sizeNewPosition({ ...T, tiers: undefined }, noSrc, 5000, 100, 4, null, { equity: 1000, openValue: 0, openPositions: 0, winRate: 90 })).toMatchObject({ ok: false });
  });
  it('explains the choice in the sizing steps', () => {
    expect(size(5, 90, 1000, 400).steps).toEqual(expect.arrayContaining([
      { step: 'equity', value: 1000 }, { step: 'open_position_value', value: 400 }, { step: 'free_cash = equity − open_position_value', value: 600 },
      { step: 'open_positions', value: 5, note: '4 or more open' },
      { step: 'trader_win_rate', value: 90, note: 'at or above 85%' },
      { step: 'base', value: 600, note: 'what is left (account value − open positions)' },
      { step: 'notional = base × tier%/100', value: 150, note: '25%' },
    ]));
    expect(size(1, 90, 1000, 400).steps).toEqual(expect.arrayContaining([
      { step: 'base', value: 1000, note: 'whole balance (account value)' },
      { step: 'notional = base × tier%/100', value: 200, note: '20%' },
    ]));
  });
});

describe('fitting a trade within the per-trader limit', () => {
  it('a trade that fits is left alone', () => {
    expect(fitWithinTraderLimit(1, 100, 300, 500, 2, 11)).toEqual({ ok: true, changed: false });
    expect(fitWithinTraderLimit(2, 100, 300, 500, 2, 11)).toEqual({ ok: true, changed: false }); // ends exactly at the limit
  });
  it('a trade that would pass the limit is reduced so the total is the limit (rounded down to the lot)', () => {
    const r = fitWithinTraderLimit(2, 100, 350, 500, 2, 11);
    expect(r).toMatchObject({ ok: true, changed: true, size: 1.5, notional: 150 });
    if (r.ok && r.changed) expect(r.deviation).toBe("size reduced from $200.00 to $150.00 so the trader's total stays at the $500 limit");
    expect(fitWithinTraderLimit(1, 140, 400, 500, 2, 11)).toMatchObject({ ok: true, changed: true, size: 0.71 }); // $99.40
  });
  it('rejects when the room left is below the minimum trade', () => {
    expect(fitWithinTraderLimit(1, 100, 495, 500, 2, 11)).toMatchObject({ ok: false, reason: 'the trader already has $495.00 of their $500 limit; the $5.00 left is below the minimum trade of $11' });
    expect(fitWithinTraderLimit(1, 100, 520, 500, 2, 11)).toMatchObject({ ok: false });
  });
});

describe('copy sizing — new positions', () => {
  it('fixed_usd: notional / price floored to lot', () => {
    const r = sizeNewPosition(P, noSrc, 1000, 140, 2, null);
    expect(r.ok && r.size).toBe(0.35);
    expect(r.ok && r.notional).toBeCloseTo(49, 6);
  });
  it('pct_account uses equity', () => {
    const r = sizeNewPosition({ ...P, mode: 'pct_account' }, noSrc, 2000, 100, 2, null);
    expect(r.ok && r.size).toBe(2);
  });
  it('pct_account refuses without equity', () => {
    const r = sizeNewPosition({ ...P, mode: 'pct_account' }, noSrc, 0, 100, 2, null);
    expect(r.ok).toBe(false);
  });
  it('multiplier needs source size and never guesses', () => {
    const r = sizeNewPosition({ ...P, mode: 'multiplier' }, noSrc, 1000, 100, 2, null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/source position size/);
    const ok = sizeNewPosition({ ...P, mode: 'multiplier', multiplier: 0.5 }, { size: 1.5, sizeBefore: null, equity: null }, 1000, 100, 2, null);
    expect(ok.ok && ok.size).toBe(0.75);
    expect(ok.ok && ok.sizeRatio).toBeCloseTo(0.5);
  });
  it('proportional needs source equity', () => {
    const r = sizeNewPosition({ ...P, mode: 'proportional' }, { size: 1, sizeBefore: null, equity: null }, 1000, 100, 2, 100);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/source account equity/);
    // source: 1 unit @100 = $100 of $1000 equity = 10%; ours: 10% of $2000 = $200 → 2 units
    const ok = sizeNewPosition({ ...P, mode: 'proportional' }, { size: 1, sizeBefore: null, equity: 1000 }, 2000, 100, 2, 100);
    expect(ok.ok && ok.size).toBe(2);
  });
  it('over max position: reject by default, cap only when configured (and logged as deviation)', () => {
    const r = sizeNewPosition({ ...P, fixedUsd: 1000 }, noSrc, 5000, 100, 2, null);
    expect(r.ok).toBe(false);
    const c = sizeNewPosition({ ...P, fixedUsd: 1000, sizeOverCapPolicy: 'cap' }, noSrc, 5000, 100, 2, null);
    expect(c.ok && c.size).toBe(5);
    expect(c.ok && c.deviations.length).toBe(1);
  });
  it('rejects below exchange minimum', () => {
    const r = sizeNewPosition({ ...P, fixedUsd: 10.5 }, noSrc, 1000, 100, 2, null);
    expect(r.ok).toBe(false);
  });
  it('records every step for audit', () => {
    const r = sizeNewPosition(P, noSrc, 1000, 140, 2, null);
    expect(r.steps.map(s => s.step)).toContain('size = floor(notional / price, szDecimals)');
  });
});

describe('copy sizing — increases and reductions', () => {
  it('uses size ratio against the new source size (target-based)', () => {
    const r = sizeAdjustment('increase', { size: 1, sizeRatio: 0.5 }, { size: 3, sizeBefore: 2, equity: null }, 100, 2, 11);
    expect(r.ok && r.size).toBe(0.5); // target 1.5
  });
  it('corrects an earlier partial fill', () => {
    // we only got 0.8 of intended 1.0 earlier; source goes 2 → 3; target 1.5 → add 0.7
    const r = sizeAdjustment('increase', { size: 0.8, sizeRatio: 0.5 }, { size: 3, sizeBefore: 2, equity: null }, 100, 2, 11);
    expect(r.ok && r.size).toBe(0.7);
  });
  it('falls back to the source change factor when no ratio', () => {
    const r = sizeAdjustment('reduce', { size: 2, sizeRatio: null }, { size: 1, sizeBefore: 4, equity: null }, 100, 2, 11);
    expect(r.ok && r.size).toBe(1.5); // keep 25%
  });
  it('never reduces below zero', () => {
    const r = sizeAdjustment('reduce', { size: 0.5, sizeRatio: 1 }, { size: 0, sizeBefore: 1, equity: null }, 100, 2, 11);
    expect(r.ok && r.size).toBe(0.5);
  });
  it('refuses when the change cannot be measured', () => {
    const r = sizeAdjustment('reduce', { size: 1, sizeRatio: null }, { size: null, sizeBefore: null, equity: null }, 100, 2, 11);
    expect(r.ok).toBe(false);
  });
  it('rejects tiny adjustments below minimum trade size', () => {
    const r = sizeAdjustment('increase', { size: 1, sizeRatio: 1 }, { size: 1.05, sizeBefore: 1, equity: null }, 100, 2, 11);
    expect(r.ok).toBe(false);
  });
});
