'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useDisplayPrefs } from './display';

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
  const load = useCallback(async () => {
    if (!path) return;
    try { setData(await api<T>(path)); setError(null); } catch (e) { setError((e as Error).message); } finally { setLoading(false); }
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
