import { describe, expect, it } from 'vitest';
import { formatPrice, formatSize, isValidPrice, slippagePrice } from '../../src/hyperliquid/precision.js';

describe('Hyperliquid precision', () => {
  it('sizes floor to szDecimals', () => {
    expect(formatSize(0.14999, 2)).toBe('0.14');
    expect(formatSize(1.0, 0)).toBe('1');
    expect(formatSize(0.000123456, 5)).toBe('0.00012');
    expect(formatSize(0.07 * 3, 2)).toBe('0.21'); // FP: 0.21000000000000002
  });
  it('prices respect 5 significant figures', () => {
    expect(formatPrice(142.3456, 2)).toBe('142.35');
    expect(formatPrice(97123.7, 5)).toBe('97124');
    expect(formatPrice(123456.7, 5)).toBe('123457'); // integer prices always valid
  });
  it('prices respect max (6 - szDecimals) decimals — the case toPrecision(5) got wrong', () => {
    // szDecimals 4 → max 2 decimals; toPrecision(5) would give 0.012345 (invalid)
    expect(formatPrice(0.0123456, 4, 'down')).toBe('0.01');
    expect(isValidPrice('0.012345', 4)).toBe(false);
    expect(isValidPrice(formatPrice(0.0123456, 0), 0)).toBe(true);
    expect(formatPrice(0.0123456, 0)).toBe('0.012346');
  });
  it('aggressive buy limit rounds down, sell rounds up (never worse than the slippage cap)', () => {
    const buy = Number(slippagePrice(100, true, 0.01, 2));
    const sell = Number(slippagePrice(100, false, 0.01, 2));
    expect(buy).toBeLessThanOrEqual(101);
    expect(buy).toBeGreaterThan(100);
    expect(sell).toBeGreaterThanOrEqual(99);
    expect(sell).toBeLessThan(100);
  });
  it('every formatted price is valid across magnitudes', () => {
    for (const szd of [0, 1, 2, 3, 4, 5]) {
      for (const px of [0.000123456, 0.0456, 1.23456, 12.3456, 1234.567, 65432.1, 123456.78]) {
        const p = formatPrice(px, szd);
        expect(isValidPrice(p, szd), `${px} szd=${szd} → ${p}`).toBe(true);
      }
    }
  });
});
