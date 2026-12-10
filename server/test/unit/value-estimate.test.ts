import { describe, expect, it } from 'vitest';
import { estimateValue } from '../../src/api/views.js';

const FEE = 0.00045 + 0.000035; // taker + Invo builder fee

describe('open position value estimate', () => {
  it('long in profit: value at the current price, margin from entry, what closing returns, net after fees', () => {
    // 1.5 SOL long at $140, 5x, now $150; $0.10 paid to open
    const e = estimateValue({ size: 1.5, entry_price: 140, leverage: 5, realized_pnl: 0, fees: 0.1 }, 150, 15, FEE)!;
    expect(e.value).toBeCloseTo(225, 9);
    expect(e.entryValue).toBeCloseTo(210, 9);
    expect(e.margin).toBeCloseTo(42, 9);
    expect(e.closeFee).toBeCloseTo(225 * FEE, 9);
    expect(e.back).toBeCloseTo(42 + 15 - 225 * FEE, 9);
    expect(e.net).toBeCloseTo(15 - 0.1 - 225 * FEE, 9);
    expect(e.priceChangePct).toBeCloseTo(7.142857, 5);
  });
  it('short losing as the price rises; realised P&L from earlier reductions counts in the net', () => {
    // 2 ETH short at $3000, 10x, now $3100: unrealised −$200; $5 realised earlier, $3 fees so far
    const e = estimateValue({ size: 2, entry_price: 3000, leverage: 10, realized_pnl: 5, fees: 3 }, 3100, -200, FEE)!;
    expect(e.value).toBeCloseTo(6200, 9);
    expect(e.margin).toBeCloseTo(600, 9);
    expect(e.back).toBeCloseTo(600 - 200 - 6200 * FEE, 9);
    expect(e.net).toBeCloseTo(5 - 200 - 3 - 6200 * FEE, 9);
  });
  it('no estimate without a current price, an entry price or a size; unknown leverage counts as 1x', () => {
    const p = { size: 1, entry_price: 100, leverage: null, realized_pnl: 0, fees: 0 };
    expect(estimateValue(p, null, null, FEE)).toBeNull();
    expect(estimateValue({ ...p, entry_price: null }, 100, 0, FEE)).toBeNull();
    expect(estimateValue({ ...p, size: 0 }, 100, 0, FEE)).toBeNull();
    expect(estimateValue(p, 100, 0, FEE)!.margin).toBe(100);
  });
});
