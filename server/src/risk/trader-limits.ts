import type { AllSettings, TraderOverrideT } from '../settings/schema.js';

/** The limits that apply to one trader's copies. */
export interface TraderLimits {
  /** dollar limit on the trader's open copies (notional at current prices) */
  usd: number;
  /** why that dollar limit, when it comes from the win-rate option (null otherwise) */
  usdWhy: string | null;
  /** at most this many of the trader's copies open at once; null = no limit */
  openCopies: number | null;
}

/**
 * Pure. Dollar limit: the trader's own (trader page), else by win rate when that option is on (High at
 * or above the threshold, Low below it or when the win rate is unknown), else the per-trader limit.
 * Open copies: the trader's own number, else the default (off unless set).
 */
export function resolveTraderLimits(r: AllSettings['risk'], o: Pick<TraderOverrideT, 'maxExposureUsd' | 'maxOpenCopies'>, winRate: number | null): TraderLimits {
  let usd = r.maxExposurePerTraderUsd;
  let usdWhy: string | null = null;
  if (o.maxExposureUsd !== undefined) usd = o.maxExposureUsd;
  else if (r.traderLimitByWinRate) {
    const t = r.traderLimitWinRatePct;
    const strong = winRate !== null && winRate >= t;
    usd = strong ? r.traderLimitHighUsd : r.traderLimitLowUsd;
    usdWhy = winRate === null ? `win rate unknown, counts as below ${t}%` : `win rate ${winRate}%, ${strong ? `${t}% or more` : `below ${t}%`}`;
  }
  return { usd, usdWhy, openCopies: o.maxOpenCopies ?? r.maxOpenCopiesPerTrader ?? null };
}
