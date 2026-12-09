import { describe, expect, it } from 'vitest';
import { sizeAdjustment, sizeNewPosition, type SizingParams } from '../../src/copy/sizing.js';

const P: SizingParams = { mode: 'fixed_usd', fixedUsd: 50, pctAccount: 10, multiplier: 2, proportionalPct: 100, maxPositionUsd: 500, sizeOverCapPolicy: 'reject', minTradeUsd: 11 };
const noSrc = { size: null, sizeBefore: null, equity: null };

const TIERS = { openPositions: 4, winRatePct: 85, highPct: 20, lowPct: 10, busyPct: 15, busyLowPct: 15 };
const T: SizingParams = { ...P, mode: 'tiered', tiers: TIERS, maxPositionUsd: 10_000 };

describe('tiered sizing (% of free cash by open positions and win rate)', () => {
  const size = (open: number, winRate: number | null, freeCash = 1000, p: SizingParams = T) =>
    sizeNewPosition(p, noSrc, 5000, 100, 4, null, { freeCash, openPositions: open, winRate });
  it('fewer than 4 open: 20% for a win rate of 85% or more, 10% below', () => {
    expect(size(0, 90)).toMatchObject({ ok: true, notional: 200 });
    expect(size(3, 85)).toMatchObject({ ok: true, notional: 200 }); // exactly at the threshold counts as meeting it
    expect(size(3, 84.99)).toMatchObject({ ok: true, notional: 100 });
  });
  it('4 or more open: 15% (both columns by default)', () => {
    expect(size(4, 97)).toMatchObject({ ok: true, notional: 150 });
    expect(size(9, 60)).toMatchObject({ ok: true, notional: 150 });
  });
  it('the percentage is of FREE cash, not equity', () => {
    expect(size(0, 90, 400)).toMatchObject({ ok: true, notional: 80 });
  });
  it('an unknown win rate counts as below the threshold', () => {
    const r = size(1, null);
    expect(r).toMatchObject({ ok: true, notional: 100 });
    expect(r.steps.find(x => x.step === 'trader_win_rate')?.note).toBe('unknown: counts as below 85%');
  });
  it('every number is configurable, including a separate busy / low-win-rate cell', () => {
    const p = { ...T, tiers: { openPositions: 2, winRatePct: 70, highPct: 30, lowPct: 5, busyPct: 12, busyLowPct: 3 } };
    expect(size(1, 75, 1000, p)).toMatchObject({ notional: 300 });
    expect(size(1, 65, 1000, p)).toMatchObject({ notional: 50 });
    expect(size(2, 75, 1000, p)).toMatchObject({ notional: 120 });
    expect(size(2, 65, 1000, p)).toMatchObject({ notional: 30 });
  });
  it('max position size and the minimum trade size still apply', () => {
    expect(size(0, 90, 1000, { ...T, maxPositionUsd: 150 })).toMatchObject({ ok: false, reason: 'computed notional $200.00 exceeds max position size $150' });
    expect(size(0, 90, 1000, { ...T, maxPositionUsd: 150, sizeOverCapPolicy: 'cap' })).toMatchObject({ ok: true, notional: 150 });
    expect(size(0, 90, 50)).toMatchObject({ ok: false }); // 20% of $50 = $10 < $11 minimum
  });
  it('refuses without free cash or without its inputs', () => {
    expect(size(0, 90, 0)).toMatchObject({ ok: false, reason: 'no free cash available (all of it is in use as margin)' });
    expect(sizeNewPosition(T, noSrc, 5000, 100, 4, null)).toMatchObject({ ok: false });
    expect(sizeNewPosition({ ...T, tiers: undefined }, noSrc, 5000, 100, 4, null, { freeCash: 1000, openPositions: 0, winRate: 90 })).toMatchObject({ ok: false });
  });
  it('explains the choice in the sizing steps', () => {
    const r = size(5, 90);
    expect(r.steps).toEqual(expect.arrayContaining([
      { step: 'free_cash', value: 1000 },
      { step: 'open_positions', value: 5, note: '4 or more open' },
      { step: 'trader_win_rate', value: 90, note: 'at or above 85%' },
      { step: 'notional = free_cash × tier%/100', value: 150, note: '15%' },
    ]));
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
