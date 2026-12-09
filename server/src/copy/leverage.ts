export interface LeverageParams {
  leverageMode: 'copy' | 'fixed';
  fixedLeverage: number;
  maxLeverage: number;
  leverageOverCapPolicy: 'reject' | 'cap';
  leverageMismatchPolicy: 'reject' | 'use_existing';
  marginMode: 'isolated' | 'cross';
}

export type LeverageResult =
  | { ok: true; leverage: number; isolated: boolean; deviations: string[]; needsUpdate: boolean }
  | { ok: false; reason: string };

/**
 * Resolve the leverage to set on Hyperliquid. Leverage changes MARGIN, not exposure —
 * position size is computed separately in notional terms (see sizing.ts).
 */
export function resolveLeverage(
  p: LeverageParams,
  sourceLeverage: number | null,
  asset: { maxLeverage: number; onlyIsolated?: boolean },
  existing: { leverage: number | null; leverageType: 'isolated' | 'cross' | null } | null,
): LeverageResult {
  const deviations: string[] = [];
  let desired: number;
  if (p.leverageMode === 'fixed') {
    desired = p.fixedLeverage;
    if (sourceLeverage !== null && sourceLeverage !== desired) deviations.push(`leverage ${desired}x (fixed) instead of source ${sourceLeverage}x`);
  } else {
    if (sourceLeverage === null || !(sourceLeverage > 0)) return { ok: false, reason: 'source leverage unknown (leverageMode=copy)' };
    desired = sourceLeverage;
  }
  if (!Number.isInteger(desired)) {
    const f = Math.max(1, Math.floor(desired));
    deviations.push(`fractional leverage ${desired}x rounded down to ${f}x (Hyperliquid requires integers)`);
    desired = f;
  }
  const cap = Math.min(p.maxLeverage, asset.maxLeverage);
  if (desired > cap) {
    const which = desired > asset.maxLeverage ? `asset max ${asset.maxLeverage}x` : `your max ${p.maxLeverage}x`;
    if (p.leverageOverCapPolicy === 'reject') return { ok: false, reason: `leverage ${desired}x exceeds ${which}` };
    deviations.push(`leverage capped from ${desired}x to ${cap}x (${which})`);
    desired = cap;
  }
  let isolated = p.marginMode === 'isolated';
  if (asset.onlyIsolated && !isolated) { isolated = true; deviations.push('asset is isolated-only; using isolated margin'); }

  if (existing && existing.leverage !== null) {
    if (existing.leverage !== desired) {
      if (p.leverageMismatchPolicy === 'reject') return { ok: false, reason: `an open position on this asset already uses ${existing.leverage}x (wanted ${desired}x)` };
      deviations.push(`using existing position leverage ${existing.leverage}x instead of ${desired}x (Hyperliquid allows one leverage per asset)`);
      return { ok: true, leverage: existing.leverage, isolated: existing.leverageType !== 'cross', deviations, needsUpdate: false };
    }
    return { ok: true, leverage: desired, isolated: existing.leverageType !== 'cross', deviations, needsUpdate: false };
  }
  return { ok: true, leverage: desired, isolated, deviations, needsUpdate: true };
}
