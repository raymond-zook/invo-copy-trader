import { roundTo } from '../lib/util.js';
import type { SIZING_MODES } from '../settings/schema.js';

export type SizingMode = typeof SIZING_MODES[number];

export interface SizingParams {
  mode: SizingMode;
  fixedUsd: number;
  pctAccount: number;
  multiplier: number;
  proportionalPct: number;
  /** tiered mode: percentages of free cash (see TradingSettings.tier*) */
  tiers?: TierParams;
  maxPositionUsd: number;
  sizeOverCapPolicy: 'reject' | 'cap';
  minTradeUsd: number;
}

export interface TierParams {
  /** this many open copies or more = the "busy" percentages */
  openPositions: number;
  /** trader win rate (%) at or above this = the higher percentages */
  winRatePct: number;
  highPct: number;
  lowPct: number;
  busyPct: number;
  busyLowPct: number;
  /** what the percentages of each row are taken of: the whole account value, or what is left of it */
  base: TierBase;
  busyBase: TierBase;
}

export type TierBase = 'account_value' | 'free_cash';

/** Account and trader facts the tiered mode needs. */
export interface TierContext {
  /** account value (balance + open profit/loss) */
  equity: number;
  /** current value of the open positions (notional); free cash = equity − this */
  openValue: number;
  /** copies currently open (as counted for max simultaneous positions) */
  openPositions: number;
  /** the trader's Invo win rate in %, null when unknown (no closed trades) */
  winRate: number | null;
}

/** Which tier percentage applies (pure; also used to explain the choice). */
export function pickTier(t: TierParams, c: Pick<TierContext, 'openPositions' | 'winRate'>): { pct: number; busy: boolean; strong: boolean } {
  const busy = c.openPositions >= t.openPositions;
  const strong = c.winRate !== null && c.winRate >= t.winRatePct;
  return { pct: busy ? (strong ? t.busyPct : t.busyLowPct) : (strong ? t.highPct : t.lowPct), busy, strong };
}

export interface SourceSizeInfo {
  /** source position size in coin units after this event (null = unknown) */
  size: number | null;
  /** source position size before this event (null = unknown) */
  sizeBefore: number | null;
  /** source account equity (USD), only if Invo provides it */
  equity: number | null;
}

export interface SizingStep { step: string; value: number | string | null; note?: string }

export type SizingResult =
  | { ok: true; size: number; notional: number; refPrice: number; steps: SizingStep[]; deviations: string[]; sizeRatio: number | null }
  | { ok: false; reason: string; steps: SizingStep[] };

/**
 * New-position sizing. Pure and fully explained: every input and intermediate value is
 * recorded in `steps` and persisted in copy_decisions.sizing for audit.
 * Never guesses: modes that need source data refuse when it is missing.
 */
export function sizeNewPosition(p: SizingParams, src: SourceSizeInfo, equity: number, refPrice: number, szDecimals: number, sourcePrice: number | null,
  tier?: TierContext): SizingResult {
  const steps: SizingStep[] = [{ step: 'mode', value: p.mode }, { step: 'reference_price', value: refPrice }];
  const deviations: string[] = [];
  if (!(refPrice > 0)) return { ok: false, reason: 'no valid reference price', steps };
  let notional: number;
  switch (p.mode) {
    case 'fixed_usd':
      notional = p.fixedUsd;
      steps.push({ step: 'notional = fixedUsd', value: notional });
      break;
    case 'pct_account':
      if (!(equity > 0)) return { ok: false, reason: 'account equity unavailable or zero', steps };
      notional = (equity * p.pctAccount) / 100;
      steps.push({ step: 'equity', value: equity }, { step: 'notional = equity × pctAccount/100', value: notional, note: `${p.pctAccount}%` });
      break;
    case 'multiplier': {
      if (src.size === null || !(src.size > 0)) return { ok: false, reason: 'multiplier sizing requires the source position size, which the signal does not provide', steps };
      const size = src.size * p.multiplier;
      notional = size * refPrice;
      steps.push({ step: 'source_size', value: src.size }, { step: 'size = source_size × multiplier', value: size, note: `×${p.multiplier}` });
      break;
    }
    case 'tiered': {
      if (!p.tiers || !tier) return { ok: false, reason: 'tiered sizing needs the account value, open positions and trader win rate', steps };
      const freeCash = Math.max(0, tier.equity - tier.openValue);
      const { pct, busy, strong } = pickTier(p.tiers, tier);
      const baseKind = busy ? p.tiers.busyBase : p.tiers.base;
      steps.push(
        { step: 'equity', value: tier.equity }, { step: 'open_position_value', value: tier.openValue },
        { step: 'free_cash = equity − open_position_value', value: freeCash },
        { step: 'open_positions', value: tier.openPositions, note: busy ? `${p.tiers.openPositions} or more open` : `fewer than ${p.tiers.openPositions} open` },
        { step: 'trader_win_rate', value: tier.winRate, note: tier.winRate === null ? `unknown: counts as below ${p.tiers.winRatePct}%` : strong ? `at or above ${p.tiers.winRatePct}%` : `below ${p.tiers.winRatePct}%` },
      );
      if (baseKind === 'free_cash' && !(freeCash > 0)) {
        return { ok: false, reason: `no free cash left: open positions ($${tier.openValue.toFixed(2)}) already use the whole account value ($${tier.equity.toFixed(2)})`, steps };
      }
      if (baseKind === 'account_value' && !(tier.equity > 0)) return { ok: false, reason: 'account value unavailable or zero', steps };
      const base = baseKind === 'free_cash' ? freeCash : tier.equity;
      notional = (base * pct) / 100;
      steps.push(
        { step: 'base', value: base, note: baseKind === 'free_cash' ? 'what is left (account value − open positions)' : 'whole balance (account value)' },
        { step: 'notional = base × tier%/100', value: notional, note: `${pct}%` },
      );
      break;
    }
    case 'proportional': {
      if (src.size === null || !(src.size > 0)) return { ok: false, reason: 'proportional sizing requires the source position size, which the signal does not provide', steps };
      if (src.equity === null || !(src.equity > 0)) return { ok: false, reason: 'proportional sizing requires the source account equity, which Invo does not provide for this trader', steps };
      if (!(equity > 0)) return { ok: false, reason: 'account equity unavailable or zero', steps };
      const srcPx = sourcePrice && sourcePrice > 0 ? sourcePrice : refPrice;
      const srcNotional = src.size * srcPx;
      const allocation = srcNotional / src.equity;
      notional = equity * allocation * (p.proportionalPct / 100);
      steps.push(
        { step: 'source_notional = source_size × source_price', value: srcNotional },
        { step: 'source_equity', value: src.equity },
        { step: 'source_allocation = source_notional / source_equity', value: allocation },
        { step: 'notional = equity × allocation × proportionalPct/100', value: notional },
      );
      break;
    }
  }
  if (notional > p.maxPositionUsd) {
    if (p.sizeOverCapPolicy === 'reject') {
      steps.push({ step: 'max_position_usd', value: p.maxPositionUsd });
      return { ok: false, reason: `computed notional $${notional.toFixed(2)} exceeds max position size $${p.maxPositionUsd}`, steps };
    }
    deviations.push(`size capped from $${notional.toFixed(2)} to max position $${p.maxPositionUsd} (sizeOverCapPolicy=cap)`);
    notional = p.maxPositionUsd;
    steps.push({ step: 'capped_notional', value: notional });
  }
  const size = roundTo(notional / refPrice, szDecimals, 'floor');
  steps.push({ step: 'size = floor(notional / price, szDecimals)', value: size, note: `szDecimals=${szDecimals}` });
  const finalNotional = size * refPrice;
  if (!(size > 0) || finalNotional < p.minTradeUsd) {
    return { ok: false, reason: `order value $${finalNotional.toFixed(2)} is below minimum trade size $${p.minTradeUsd}`, steps };
  }
  const sizeRatio = src.size && src.size > 0 ? size / src.size : null;
  steps.push({ step: 'final_notional', value: finalNotional }, { step: 'size_ratio (ours/source)', value: sizeRatio });
  return { ok: true, size, notional: finalNotional, refPrice, steps, deviations, sizeRatio };
}

export type LimitFit =
  | { ok: true; changed: false }
  | { ok: true; changed: true; size: number; notional: number; step: SizingStep; deviation: string }
  | { ok: false; reason: string; step: SizingStep };

/**
 * Shrink an order so the trader's total exposure ends at their limit instead of passing it (pure).
 * `used` = the trader's current exposure. Rounded down to the lot size; when the room left is below the
 * minimum trade the order cannot be placed.
 */
export function fitWithinTraderLimit(size: number, refPrice: number, used: number, limit: number, szDecimals: number, minTradeUsd: number): LimitFit {
  const notional = size * refPrice;
  if (used + notional <= limit + 1e-9) return { ok: true, changed: false };
  const room = limit - used;
  const fitted = room > 0 ? roundTo(room / refPrice, szDecimals, 'floor') : 0;
  const fittedNotional = fitted * refPrice;
  if (!(fitted > 0) || fittedNotional < minTradeUsd) {
    return {
      ok: false,
      reason: `the trader already has $${used.toFixed(2)} of their $${limit} limit; the $${Math.max(0, room).toFixed(2)} left is below the minimum trade of $${minTradeUsd}`,
      step: { step: 'trader_limit', value: used, note: `limit $${limit}` },
    };
  }
  return {
    ok: true, changed: true, size: fitted, notional: fittedNotional,
    step: { step: 'fit_to_trader_limit', value: fittedNotional, note: `trader at $${used.toFixed(2)} of $${limit}: reduced from $${notional.toFixed(2)}` },
    deviation: `size reduced from $${notional.toFixed(2)} to $${fittedNotional.toFixed(2)} so the trader's total stays at the $${limit} limit`,
  };
}

export interface ExistingCopy { size: number; sizeRatio: number | null }

/**
 * Size change for a source increase or reduction. Target-based (not delta-based) so prior
 * partial fills are corrected: target = ratio × new_source_size, or our_size × new/before.
 * Returns the signed delta in coin units (positive = add, negative = reduce).
 */
export function sizeAdjustment(kind: 'increase' | 'reduce', copy: ExistingCopy, src: SourceSizeInfo, refPrice: number, szDecimals: number, minTradeUsd: number): SizingResult {
  const steps: SizingStep[] = [{ step: 'event', value: kind }, { step: 'our_size', value: copy.size }];
  let target: number;
  if (copy.sizeRatio !== null && src.size !== null && src.size >= 0) {
    target = copy.sizeRatio * src.size;
    steps.push({ step: 'size_ratio', value: copy.sizeRatio }, { step: 'source_size_after', value: src.size }, { step: 'target = ratio × source_size_after', value: target });
  } else if (src.size !== null && src.sizeBefore !== null && src.sizeBefore > 0) {
    const f = src.size / src.sizeBefore;
    target = copy.size * f;
    steps.push({ step: 'source_size_before', value: src.sizeBefore }, { step: 'source_size_after', value: src.size }, { step: 'target = our_size × after/before', value: target, note: `factor ${f}` });
  } else {
    return { ok: false, reason: `cannot determine the size of the source ${kind}: source position size not available`, steps };
  }
  const rounded = roundTo(target, szDecimals, kind === 'increase' ? 'floor' : 'ceil');
  let delta = roundTo(rounded - copy.size, szDecimals, 'round');
  if (kind === 'increase' && delta <= 0) return { ok: false, reason: 'already at or above target size (nothing to add)', steps };
  if (kind === 'reduce' && delta >= 0) return { ok: false, reason: 'already at or below target size (nothing to reduce)', steps };
  if (kind === 'reduce' && copy.size + delta <= 0) delta = -copy.size;
  const notional = Math.abs(delta) * refPrice;
  steps.push({ step: 'target_rounded', value: rounded }, { step: 'delta', value: delta }, { step: 'order_notional', value: notional });
  if (notional < minTradeUsd) return { ok: false, reason: `${kind} order value $${notional.toFixed(2)} is below minimum trade size $${minTradeUsd}`, steps };
  return { ok: true, size: Math.abs(delta), notional, refPrice, steps, deviations: [], sizeRatio: copy.sizeRatio };
}
