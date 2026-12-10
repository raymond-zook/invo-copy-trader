import { describe, expect, it } from 'vitest';
import { RiskSettings, TraderOverride } from '../../src/settings/schema.js';
import { resolveTraderLimits } from '../../src/risk/trader-limits.js';

const R = RiskSettings.parse({});

describe('per-trader limits', () => {
  it('both options are off by default: the $500 per-trader limit and no open-copy limit', () => {
    expect(R).toMatchObject({ traderLimitByWinRate: false, traderLimitWinRatePct: 85, traderLimitHighUsd: 500, traderLimitLowUsd: 250, maxOpenCopiesPerTrader: null });
    expect(resolveTraderLimits(R, {}, 99)).toEqual({ usd: 500, usdWhy: null, openCopies: null });
    expect(resolveTraderLimits(R, {}, 10)).toEqual({ usd: 500, usdWhy: null, openCopies: null });
  });
  it('dollar limit by win rate when switched on; unknown counts as below', () => {
    const r = { ...R, traderLimitByWinRate: true };
    expect(resolveTraderLimits(r, {}, 91)).toMatchObject({ usd: 500, usdWhy: 'win rate 91%, 85% or more' });
    expect(resolveTraderLimits(r, {}, 85)).toMatchObject({ usd: 500 });
    expect(resolveTraderLimits(r, {}, 84.9)).toMatchObject({ usd: 250, usdWhy: 'win rate 84.9%, below 85%' });
    expect(resolveTraderLimits(r, {}, null)).toMatchObject({ usd: 250, usdWhy: 'win rate unknown, counts as below 85%' });
    const custom = { ...r, traderLimitWinRatePct: 70, traderLimitHighUsd: 800, traderLimitLowUsd: 100 };
    expect(resolveTraderLimits(custom, {}, 75).usd).toBe(800);
    expect(resolveTraderLimits(custom, {}, 65).usd).toBe(100);
  });
  it("a trader's own dollar limit wins over both", () => {
    expect(resolveTraderLimits({ ...R, traderLimitByWinRate: true }, { maxExposureUsd: 300 }, 99)).toEqual({ usd: 300, usdWhy: null, openCopies: null });
    expect(resolveTraderLimits(R, { maxExposureUsd: 300 }, null).usd).toBe(300);
  });
  it("open copies: the default when set, a trader's own number always (even with the default off)", () => {
    expect(resolveTraderLimits({ ...R, maxOpenCopiesPerTrader: 3 }, {}, null).openCopies).toBe(3);
    expect(resolveTraderLimits({ ...R, maxOpenCopiesPerTrader: 3 }, { maxOpenCopies: 5 }, null).openCopies).toBe(5);
    expect(resolveTraderLimits(R, { maxOpenCopies: 2 }, null).openCopies).toBe(2);
  });
  it('validates the new settings', () => {
    expect(RiskSettings.safeParse({ maxOpenCopiesPerTrader: 0 }).success).toBe(false);
    expect(RiskSettings.safeParse({ maxOpenCopiesPerTrader: 2.5 }).success).toBe(false);
    expect(RiskSettings.safeParse({ maxOpenCopiesPerTrader: 4, traderLimitByWinRate: true, traderLimitHighUsd: 600, traderLimitLowUsd: 200 }).success).toBe(true);
    expect(RiskSettings.safeParse({ traderLimitLowUsd: 0 }).success).toBe(false);
    expect(RiskSettings.safeParse({ traderLimitWinRatePct: 101 }).success).toBe(false);
    expect(TraderOverride.safeParse({ maxOpenCopies: 3 }).success).toBe(true);
    expect(TraderOverride.safeParse({ maxOpenCopies: 0 }).success).toBe(false);
  });
});
