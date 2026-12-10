export interface LeverageParams {
  leverageMode: 'copy' | 'fixed';
  fixedLeverage: number;
  maxLeverage: number;
  leverageOverCapPolicy: 'reject' | 'cap';
  leverageMismatchPolicy: 'reject' | 'use_existing';
  marginMode: 'isolated' | 'cross';
  /** at most this % of the coin's maximum leverage (null/absent = off); see TradingSettings */
  coinLeverageCapPct?: number | null;
  coinLeverageCapPolicy?: 'lower' | 'skip';
}

/**
 * How far price can move against an isolated position before Hyperliquid liquidates it, in % of the
 * entry price: maintenance margin is half the initial margin at the coin's maximum leverage (the same
 * model as the paper exchange's liquidation price).
 */
export function liquidationRoomPct(side: 'long' | 'short', leverage: number, maxLeverage: number): number {
  const mm = 1 / (2 * Math.max(1, maxLeverage));
  const room = side === 'long' ? 1 - (1 - 1 / leverage) / (1 - mm) : (1 + 1 / leverage) / (1 + mm) - 1;
  return Math.min(100, room * 100);
}

/** The highest leverage the coin share allows: pct of the coin's maximum, rounded down, at least 1x. */
export function coinLeverageCap(maxLeverage: number, pct: number): number {
  return Math.max(1, Math.floor((maxLeverage * pct) / 100 + 1e-9));
}

export type LeverageResult =
  | { ok: true; leverage: number; isolated: boolean; deviations: string[]; needsUpdate: boolean; lowered?: LeverageLowered }
  | { ok: false; reason: string };

/** The coin leverage share lowered the copy's leverage; liquidation distances in % of entry when the side is known. */
export interface LeverageLowered { from: number; to: number; roomFromPct?: number; roomToPct?: number }

/** How a copy alert says the leverage was lowered: ", at 1x instead of 3x (liquidation 71% away instead of 14%)". */
export function loweredNote(l: LeverageLowered | undefined): string {
  if (!l) return '';
  const rooms = l.roomFromPct != null && l.roomToPct != null ? ` (liquidation ${l.roomToPct.toFixed(0)}% away instead of ${l.roomFromPct.toFixed(0)}%)` : '';
  return `, at ${l.to}x instead of ${l.from}x${rooms}`;
}

/**
 * Resolve the leverage to set on Hyperliquid. Leverage changes MARGIN, not exposure —
 * position size is computed separately in notional terms (see sizing.ts).
 */
export function resolveLeverage(
  p: LeverageParams,
  sourceLeverage: number | null,
  asset: { maxLeverage: number; onlyIsolated?: boolean; name?: string },
  existing: { leverage: number | null; leverageType: 'isolated' | 'cross' | null } | null,
  side?: 'long' | 'short',
): LeverageResult {
  const deviations: string[] = [];
  let lowered: LeverageLowered | undefined;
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
  const share = p.coinLeverageCapPct;
  if (share != null && Number.isFinite(asset.maxLeverage) && asset.maxLeverage >= 1) {
    const room = coinLeverageCap(asset.maxLeverage, share);
    if (desired > room) {
      const coin = asset.name ?? 'the coin';
      const ofMax = `${share}% of ${coin}'s ${asset.maxLeverage}x maximum on Hyperliquid`;
      const away = (lev: number) => side ? `${liquidationRoomPct(side, lev, asset.maxLeverage).toFixed(0)}%` : '';
      if (p.coinLeverageCapPolicy === 'skip') {
        return { ok: false, reason: `leverage ${desired}x is more than ${ofMax}${side ? ` (liquidation would be ${away(desired)} away)` : ''}` };
      }
      deviations.push(`leverage lowered from ${desired}x to ${room}x (copies use at most ${ofMax})${side ? `: liquidation ${away(room)} away instead of ${away(desired)}` : ''}`);
      lowered = { from: desired, to: room, ...(side ? { roomFromPct: liquidationRoomPct(side, desired, asset.maxLeverage), roomToPct: liquidationRoomPct(side, room, asset.maxLeverage) } : {}) };
      desired = room;
    }
  }
  let isolated = p.marginMode === 'isolated';
  if (asset.onlyIsolated && !isolated) { isolated = true; deviations.push('asset is isolated-only; using isolated margin'); }

  if (existing && existing.leverage !== null) {
    if (existing.leverage !== desired) {
      if (p.leverageMismatchPolicy === 'reject') return { ok: false, reason: `an open position on this asset already uses ${existing.leverage}x (wanted ${desired}x)` };
      deviations.push(`using existing position leverage ${existing.leverage}x instead of ${desired}x (Hyperliquid allows one leverage per asset)`);
      return { ok: true, leverage: existing.leverage, isolated: existing.leverageType !== 'cross', deviations, needsUpdate: false };
    }
    return { ok: true, leverage: desired, isolated: existing.leverageType !== 'cross', deviations, needsUpdate: false, ...(lowered ? { lowered } : {}) };
  }
  return { ok: true, leverage: desired, isolated, deviations, needsUpdate: true, ...(lowered ? { lowered } : {}) };
}
