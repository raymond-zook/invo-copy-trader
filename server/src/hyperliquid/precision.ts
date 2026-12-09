import { fmtNum, roundTo } from '../lib/util.js';

/**
 * Hyperliquid perp precision rules (docs: "Tick and lot size"):
 *  - size must be a multiple of 10^-szDecimals
 *  - price: at most 5 significant figures AND at most (6 - szDecimals) decimals;
 *    integer prices are always valid regardless of significant figures.
 * The original code used toPrecision(5) only, which breaks for low-priced assets.
 */
export const MAX_PERP_DECIMALS = 6;

export function formatSize(size: number, szDecimals: number, mode: 'floor' | 'round' = 'floor'): string {
  if (!(size >= 0)) throw new Error(`invalid size ${size}`);
  return fmtNum(roundTo(size, szDecimals, mode), szDecimals);
}

/**
 * Round a price to a valid tick. `direction` controls which way to round:
 * for an aggressive BUY limit we round DOWN (never pay more than the cap),
 * for a SELL limit we round UP (never sell below the floor).
 */
export function formatPrice(px: number, szDecimals: number, direction: 'down' | 'up' | 'nearest' = 'nearest'): string {
  if (!(px > 0) || !Number.isFinite(px)) throw new Error(`invalid price ${px}`);
  const maxDecimals = Math.max(0, MAX_PERP_DECIMALS - szDecimals);
  const mode = direction === 'down' ? 'floor' : direction === 'up' ? 'ceil' : 'round';
  // significant-figure limit expressed as allowed decimals for this magnitude
  const intDigits = Math.floor(Math.log10(px)) + 1; // 1234.5 → 4 ; 0.0123 → -1
  const sigDecimals = Math.max(0, 5 - intDigits);
  const decimals = Math.min(maxDecimals, sigDecimals);
  let r = roundTo(px, decimals, mode);
  if (r <= 0) r = 10 ** -decimals; // never produce a zero price
  return fmtNum(r, decimals);
}

export function isValidPrice(pxStr: string, szDecimals: number): boolean {
  const px = Number(pxStr);
  if (!(px > 0)) return false;
  if (Number.isInteger(px)) return true;
  const dec = pxStr.includes('.') ? pxStr.split('.')[1].length : 0;
  if (dec > MAX_PERP_DECIMALS - szDecimals) return false;
  const sig = pxStr.replace('.', '').replace(/^0+/, '').length;
  return sig <= 5;
}

/** Aggressive IOC limit price from a reference price and a slippage fraction. */
export function slippagePrice(ref: number, isBuy: boolean, slippage: number, szDecimals: number): string {
  const raw = isBuy ? ref * (1 + slippage) : ref * (1 - slippage);
  return formatPrice(raw, szDecimals, isBuy ? 'down' : 'up');
}
