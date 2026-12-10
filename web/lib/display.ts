'use client';
import { useSyncExternalStore } from 'react';
import { DEFAULT_DISPLAY, isDisplayPrefs, zoneLabel, zoneOptions, type DisplayPrefs } from './tz';

/**
 * How the dashboard shows times (Settings → Display; stored with the settings, cached in this browser
 * so pages render in the chosen zone straight away). Display only: the bot itself keeps UTC.
 */
const KEY = 'copytrader.display';

function cached(): DisplayPrefs {
  if (typeof window === 'undefined') return DEFAULT_DISPLAY;
  try { const v = JSON.parse(window.localStorage.getItem(KEY) ?? 'null'); return isDisplayPrefs(v) ? v : DEFAULT_DISPLAY; } catch { return DEFAULT_DISPLAY; }
}

let prefs: DisplayPrefs = cached();
const listeners = new Set<() => void>();
const fmts = new Map<string, Intl.DateTimeFormat>();

export function displayPrefs(): DisplayPrefs { return prefs; }

export function setDisplayPrefs(p: unknown) {
  if (!isDisplayPrefs(p) || (p.timeZone === prefs.timeZone && p.clock === prefs.clock)) return;
  prefs = { timeZone: p.timeZone, clock: p.clock };
  try { window.localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* private mode */ }
  fmts.clear();
  listeners.forEach(l => l());
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
/** Re-renders the caller when the display preference changes. */
export function useDisplayPrefs(): DisplayPrefs {
  return useSyncExternalStore(subscribe, () => prefs, () => DEFAULT_DISPLAY);
}

/** A formatter with the current preference applied (cached per preference). */
export function formatterFor(name: string, o: Intl.DateTimeFormatOptions, p: DisplayPrefs = prefs): Intl.DateTimeFormat {
  if (p !== prefs) return new Intl.DateTimeFormat(undefined, { ...o, ...zoneOptions(p) });
  let f = fmts.get(name);
  if (!f) { f = new Intl.DateTimeFormat(undefined, { ...o, ...zoneOptions(p) }); fmts.set(name, f); }
  return f;
}

type T = number | Date;
/** 12/10/26, 2:26:21 PM */
export const fmtDateTime = (t: T) => formatterFor('datetime', { dateStyle: 'short', timeStyle: 'medium' }).format(t);
/** Dec 10, 2:26 PM */
export const fmtShortDateTime = (t: T) => formatterFor('short', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t);
/** 2:26 PM */
export const fmtClock = (t: T) => formatterFor('clock', { hour: 'numeric', minute: '2-digit' }).format(t);
/** Dec 10 */
export const fmtDay = (t: T) => formatterFor('day', { month: 'short', day: 'numeric' }).format(t);
/** " ET" when showing Eastern time, else "" */
export const zoneSuffix = () => { const z = zoneLabel(prefs); return z ? ` ${z}` : ''; };
