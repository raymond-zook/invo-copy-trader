// Time-zone arithmetic for showing times (no React, so it can be checked on its own).

export type TimeZonePref = 'local' | 'America/New_York';
export type ClockPref = 'auto' | '12h' | '24h';
export type DisplayPrefs = { timeZone: TimeZonePref; clock: ClockPref };
export const DEFAULT_DISPLAY: DisplayPrefs = { timeZone: 'local', clock: 'auto' };

export function isDisplayPrefs(v: unknown): v is DisplayPrefs {
  const o = v as DisplayPrefs | null;
  return !!o && (o.timeZone === 'local' || o.timeZone === 'America/New_York') && (o.clock === 'auto' || o.clock === '12h' || o.clock === '24h');
}

/** Short name of the chosen zone for labels, or null for the device's own zone. */
export function zoneLabel(p: DisplayPrefs): string | null {
  return p.timeZone === 'America/New_York' ? 'ET' : null;
}

/** Intl options that apply the preference (zone and 12/24-hour clock). */
export function zoneOptions(p: DisplayPrefs): Intl.DateTimeFormatOptions {
  return {
    ...(p.timeZone === 'local' ? {} : { timeZone: p.timeZone }),
    ...(p.clock === 'auto' ? {} : { hourCycle: p.clock === '12h' ? 'h12' : 'h23' }),
  };
}

const partsFmts = new Map<string, Intl.DateTimeFormat>();
function partsFmt(timeZone: string) {
  let f = partsFmts.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    partsFmts.set(timeZone, f);
  }
  return f;
}

/** The display zone's offset from UTC at instant t, in ms (e.g. −5 h for EST, −4 h for EDT). */
export function zoneOffsetMs(p: DisplayPrefs, t: number): number {
  if (p.timeZone === 'local') return -new Date(t).getTimezoneOffset() * 60_000;
  const parts = partsFmt(p.timeZone).formatToParts(new Date(t));
  const v = (type: string) => Number(parts.find(x => x.type === type)?.value ?? 0);
  const wall = Date.UTC(v('year'), v('month') - 1, v('day'), v('hour') % 24, v('minute'), v('second'));
  return wall - Math.floor(t / 1000) * 1000;
}

/** The instant whose wall-clock time in the display zone is `wall` (wall-clock ms counted as if UTC). */
export function wallToUtc(p: DisplayPrefs, wall: number): number {
  const guess = wall - zoneOffsetMs(p, wall);
  return wall - zoneOffsetMs(p, guess);
}

const MIN = 60_000, HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
const STEPS = [5 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 91 * DAY];

/**
 * Axis ticks between t0 and t1 at round wall-clock times of the display zone (every 3 hours, midnight…),
 * at most about maxTicks. `midnight` marks ticks at the start of a day (to label with the date).
 */
export function timeTicks(p: DisplayPrefs, t0: number, t1: number, maxTicks: number): { t: number; midnight: boolean }[] {
  const step = STEPS.find(s => (t1 - t0) / s <= maxTicks) ?? STEPS[STEPS.length - 1];
  const stride = step < DAY ? step : Math.round(step / DAY) * DAY;
  const unit = step < DAY ? step : DAY;
  const out: { t: number; midnight: boolean }[] = [];
  let wall = Math.ceil((t0 + zoneOffsetMs(p, t0)) / unit) * unit;
  for (let guard = 0; guard < 80; guard++, wall += stride) {
    const t = wallToUtc(p, wall);
    if (t > t1) break;
    if (t >= t0) out.push({ t, midnight: wall % DAY === 0 });
  }
  return out;
}

/** Start of the current UTC day (the bot's daily boundary), as an instant. */
export function utcMidnight(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
