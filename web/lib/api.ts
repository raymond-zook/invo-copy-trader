'use client';
import { fmtDateTime } from './display';

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly issues?: string[]) { super(message); }
}

/** Same-origin JSON API client. Mutations carry the CSRF header the API requires. */
export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'x-requested-with': 'copytrader' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
    window.location.href = '/login/';
    throw new ApiError('unauthorized', 401);
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(data?.error === 'validation' ? (data.issues ?? []).join('; ') : (data?.error ?? res.statusText), res.status, data?.issues);
  // worker commands report failures inside a 200
  if (data && typeof data === 'object' && data.status === 'failed' && 'error' in data) throw new ApiError(String(data.error), 422);
  return data as T;
}

export const fmtUsd = (v: number | null | undefined, digits = 2) =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const fmtNum = (v: number | string | null | undefined, digits = 4) => {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—';
};
export const fmtPct = (v: number | null | undefined, digits = 1) => (v === null || v === undefined ? '—' : `${v.toFixed(digits)}%`);
/** date and time in the zone and clock chosen under Settings → Display */
export const fmtTime = (v: string | null | undefined) => (v ? fmtDateTime(new Date(v)) : '—');
export function ago(v: string | null | undefined): string {
  if (!v) return 'never';
  const s = Math.max(0, (Date.now() - new Date(v).getTime()) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
export function duration(from: string | null | undefined, to?: string | null): string {
  if (!from) return '—';
  const s = ((to ? new Date(to).getTime() : Date.now()) - new Date(from).getTime()) / 1000;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
}
