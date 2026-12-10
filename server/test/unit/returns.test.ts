import { describe, expect, it } from 'vitest';
import { copyReturn, describeReturn, signedPct, signedUsd } from '../../src/positions/returns.js';
import { liquidationDistancePct, nextLevel } from '../../src/positions/liquidation-watch.js';

describe('what a closed copy returned', () => {
  it('long: return on margin, price move and fees', () => {
    // bought 1 @ 100 at 10x (margin $10), sold @ 102: +$2 realised, $0.09 fees
    const r = copyReturn({ direction: 'long', leverage: 10, realized_pnl: 2, fees: 0.09, bought_value: 100, bought_size: 1, sold_value: 102, sold_size: 1 });
    expect(r.net).toBeCloseTo(1.91, 10);
    expect(r.margin).toBeCloseTo(10, 10);
    expect(r.returnPct).toBeCloseTo(19.1, 10);
    expect(r.movePct).toBeCloseTo(2, 10);
    expect(r.feesPct).toBeCloseTo(0.09, 10);
    expect(describeReturn(r, 10)).toBe('return +19.10% on its $10.00 margin (net +$1.91 after fees; price moved 2.00% in its favour, 10x)');
  });

  it('short that lost, added to at a worse price: the margin counts everything put up', () => {
    // short 1 @ 100, add 1 @ 104 (average 102), close 2 @ 105: −$6 realised; 5x → margin (100 + 104) / 5
    const r = copyReturn({ direction: 'short', leverage: 5, realized_pnl: -6, fees: 0.2, bought_value: 204, bought_size: 2, sold_value: 210, sold_size: 2 });
    expect(r.margin).toBeCloseTo(40.8, 10);
    expect(r.returnPct).toBeCloseTo((-6.2 / 40.8) * 100, 10);
    expect(r.movePct).toBeCloseTo((-(105 - 102) / 102) * 100, 10);
    expect(describeReturn(r, 5)).toBe('return −15.20% on its $40.80 margin (net −$6.20 after fees; price moved 2.94% against it, 5x)');
  });

  it('no priced fills: nothing to measure, the alert keeps the plain P&L', () => {
    const r = copyReturn({ direction: 'long', leverage: null, realized_pnl: 0, fees: 0, bought_value: 0, bought_size: 0, sold_value: 0, sold_size: 0 });
    expect(r).toMatchObject({ margin: null, returnPct: null, movePct: null, feesPct: null });
    expect(describeReturn(r, null)).toBeNull();
  });

  it('signs: a true minus, and never −0', () => {
    expect(signedPct(1.234)).toBe('+1.23%');
    expect(signedPct(-0.001)).toBe('0.00%');
    expect(signedPct(-1.26, 1)).toBe('−1.3%');
    expect(signedUsd(2.5)).toBe('+$2.50');
    expect(signedUsd(-0.004)).toBe('$0.00');
  });
});

describe('distance to liquidation', () => {
  it('as a % of the price, positive while safe', () => {
    expect(liquidationDistancePct('long', 100, 97)).toBeCloseTo(3, 10);
    expect(liquidationDistancePct('short', 100, 103)).toBeCloseTo(3, 10);
    expect(liquidationDistancePct('long', 96, 97)).toBeLessThan(0);
  });

  it('alerts when the level rises; a price hovering near the line does not repeat; re-armed only when well clear', () => {
    expect(nextLevel(5, 3, 0)).toEqual({ level: 0, alert: false });
    expect(nextLevel(2.9, 3, 0)).toEqual({ level: 1, alert: true });
    expect(nextLevel(2.5, 3, 1)).toEqual({ level: 1, alert: false });
    expect(nextLevel(3.5, 3, 1)).toEqual({ level: 1, alert: false });
    expect(nextLevel(0.9, 3, 1)).toEqual({ level: 2, alert: true });
    expect(nextLevel(2, 3, 2)).toEqual({ level: 2, alert: false });
    expect(nextLevel(4.6, 3, 2)).toEqual({ level: 0, alert: false });
    expect(nextLevel(0.5, 3, 0)).toEqual({ level: 2, alert: true }); // straight to the second level: one alert
  });
});
