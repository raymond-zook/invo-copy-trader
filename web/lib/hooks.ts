'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useDisplayPrefs } from './display';
import { mergeDraft, sameValue } from './draft';

type Listener = (msg: any) => void;
const listeners = new Set<Listener>();
let ws: WebSocket | null = null;
let wsState: 'connecting' | 'open' | 'closed' = 'closed';
const stateListeners = new Set<(s: typeof wsState) => void>();

function connect() {
  if (typeof window === 'undefined' || ws) return;
  wsState = 'connecting';
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${window.location.host}/api/ws`);
  ws.onopen = () => { wsState = 'open'; stateListeners.forEach(f => f(wsState)); };
  ws.onmessage = e => { let m: any; try { m = JSON.parse(e.data); } catch { return; } listeners.forEach(l => l(m)); };
  ws.onclose = () => { ws = null; wsState = 'closed'; stateListeners.forEach(f => f(wsState)); setTimeout(connect, 3000); };
}

/** Subscribe to realtime worker events (relayed from Postgres NOTIFY). */
export function useRealtime(fn: Listener) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    connect();
    const l: Listener = m => ref.current(m);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
}

export function useWsState() {
  const [s, setS] = useState(wsState);
  useEffect(() => { connect(); stateListeners.add(setS); return () => { stateListeners.delete(setS); }; }, []);
  return s;
}

/** Fetch + auto-refresh on interval and on relevant realtime events. */
export function useApi<T = any>(path: string | null, opts: { refreshMs?: number; events?: string[] } = {}) {
  useDisplayPrefs(); // times on the page follow Settings → Display
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // reloads can overlap (a timer, a realtime event, a save): an answer older than one already shown is dropped
  const asked = useRef(0);
  const shown = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const n = ++asked.current;
    try {
      const d = await api<T>(path);
      if (n < shown.current) return;
      shown.current = n; setData(d); setError(null);
    } catch (e) { if (n >= shown.current) setError((e as Error).message); } finally { setLoading(false); }
  }, [path]);
  useEffect(() => {
    void load();
    if (!opts.refreshMs) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, opts.refreshMs);
    return () => clearInterval(t);
  }, [load, opts.refreshMs]);
  const evs = opts.events ?? ['signal', 'trading_state', 'command', 'reconcile', 'settings', 'system_event'];
  useRealtime(m => { if (evs.includes(m?.type)) void load(); });
  return { data, error, loading, reload: load, setData };
}

/**
 * A form's editable copy of values loaded from the server. The page reloads its data whenever the bot
 * reports activity, so a reload updates only the fields the user has not changed (lib/draft.ts):
 * edits survive until they are saved. After a save succeeds, call saved(the draft as sent), so the
 * reload that follows replaces those fields with the server's copy and the form shows no unsaved edits.
 */
export function useDraft<T extends Record<string, any>>(values: T) {
  const [draft, setDraft] = useState<T>(values);
  const base = useRef<T>(values);
  useEffect(() => {
    const prev = base.current;
    base.current = values;
    if (!sameValue(prev, values)) setDraft(d => mergeDraft(prev, values, d));
  }, [values]);
  const saved = useCallback((sent: T) => { base.current = sent; }, []);
  return [draft, setDraft, saved] as const;
}
