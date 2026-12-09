export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  try { return JSON.stringify(e); } catch { return String(e); }
}

/** Parse a number from unknown API data. Returns null for anything non-finite. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.length ? v : null;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  return null;
}

export function toDate(v: unknown): Date | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') {
    // seconds vs milliseconds heuristic: anything < 1e12 is seconds
    const d = new Date(v < 1e12 ? v * 1000 : v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof v === 'string') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** Round to `decimals` places with a direction. Uses scaled integers to avoid FP drift. */
export function roundTo(value: number, decimals: number, mode: 'floor' | 'ceil' | 'round' = 'round'): number {
  const f = 10 ** decimals;
  const scaled = value * f;
  // tolerate tiny binary error before applying floor/ceil
  const eps = 1e-9 * Math.max(1, Math.abs(scaled));
  let r: number;
  if (mode === 'floor') r = Math.floor(scaled + eps);
  else if (mode === 'ceil') r = Math.ceil(scaled - eps);
  else r = Math.round(scaled);
  return r / f;
}

/** Format a number as a plain decimal string without exponent and without trailing zeros. */
export function fmtNum(n: number, maxDecimals = 8): string {
  const s = n.toFixed(maxDecimals);
  const t = s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  return t === '-0' ? '0' : t;
}

export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, rej) => { t = setTimeout(() => rej(new TimeoutError(`${label} timed out after ${ms}ms`)), ms); }),
  ]);
}

export class TimeoutError extends Error {
  override name = 'TimeoutError';
}

/** "@username" for messages; falls back to a short id when Invo gave no username. */
export function traderLabel(username: string | null | undefined, invoUserId: string | null | undefined): string {
  if (username) return `@${username}`;
  return invoUserId ? `trader ${invoUserId.slice(0, 8)}…` : 'unknown trader';
}
