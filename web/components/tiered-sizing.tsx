'use client';
import { useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { Badge, Button, Card, inputCls } from '@/components/ui';
import { useDraft } from '@/lib/hooks';

const KEYS = ['tierOpenPositions', 'tierWinRatePct', 'tierHighPct', 'tierLowPct', 'tierBusyPct', 'tierBusyLowPct'] as const;
type Key = typeof KEYS[number];
/** what each row's percentages are taken of: account_value (whole balance) or free_cash (what's left) */
const BASE_KEYS = ['tierBase', 'tierBusyBase'] as const;
type BaseKey = typeof BASE_KEYS[number];
/** mirrors server/src/settings/schema.ts */
const LIMITS: Record<Key, { min: number; max: number; int?: boolean; minExclusive?: boolean }> = {
  tierOpenPositions: { min: 1, max: 200, int: true },
  tierWinRatePct: { min: 0, max: 100 },
  tierHighPct: { min: 0, max: 100, minExclusive: true },
  tierLowPct: { min: 0, max: 100, minExclusive: true },
  tierBusyPct: { min: 0, max: 100, minExclusive: true },
  tierBusyLowPct: { min: 0, max: 100, minExclusive: true },
};

function check(k: Key, v: string): string | null {
  if (v.trim() === '') return 'required';
  const n = Number(v);
  const l = LIMITS[k];
  if (!Number.isFinite(n)) return 'number';
  if (l.int && !Number.isInteger(n)) return 'whole number';
  if (l.minExclusive ? n <= l.min : n < l.min) return l.minExclusive ? `> ${l.min}` : `min ${l.min}`;
  if (n > l.max) return `max ${l.max}`;
  return null;
}

/**
 * Tiered sizing: the % of free cash a new copy uses, by how many copies are open and the trader's
 * Invo win rate. Saved into the trading settings (only these fields).
 */
export function TieredSizing({ trading, reload, toast }: { trading: any; reload: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const load = () => Object.fromEntries(KEYS.map(k => [k, String(trading[k] ?? '')])) as Record<Key, string>;
  const loadBases = () => Object.fromEntries(BASE_KEYS.map(k => [k, String(trading[k] ?? '')])) as Record<BaseKey, string>;
  const fromServer = useMemo(load, [trading]); // eslint-disable-line react-hooks/exhaustive-deps
  const basesFromServer = useMemo(loadBases, [trading]); // eslint-disable-line react-hooks/exhaustive-deps
  // edits survive the page's reloads until saved (lib/draft.ts)
  const [v, setV, savedV] = useDraft<Record<Key, string>>(fromServer);
  const [b, setB, savedB] = useDraft<Record<BaseKey, string>>(basesFromServer);
  const [busy, setBusy] = useState<string | null>(null);
  const errors = Object.fromEntries(KEYS.map(k => [k, check(k, v[k])])) as Record<Key, string | null>;
  const dirty = KEYS.some(k => v[k] !== String(trading[k] ?? '')) || BASE_KEYS.some(k => b[k] !== String(trading[k] ?? ''));
  const active = trading.sizingMode === 'tiered';

  const put = async (key: string, body: any, done: string, onSaved?: () => void) => {
    setBusy(key);
    try { await api('/settings/trading', { method: 'PUT', body }); onSaved?.(); toast(done); reload(); } catch (e) { toast((e as Error).message, 'err'); } finally { setBusy(null); }
  };
  const save = () => {
    if (KEYS.some(k => errors[k])) { toast('Fix the highlighted numbers', 'err'); return; }
    const sentV = v, sentB = b;
    return put('save', { ...Object.fromEntries(KEYS.map(k => [k, Number(v[k])])), ...b }, 'Tiered sizing saved', () => { savedV(sentV); savedB(sentB); });
  };
  const baseSelect = (k: BaseKey) => (
    <select aria-label={k} className={`${inputCls} mt-1`} value={b[k]} onChange={e => setB({ ...b, [k]: e.target.value })}>
      <option value="account_value">of whole balance</option>
      <option value="free_cash">of what&rsquo;s left</option>
    </select>
  );

  const n = Number(v.tierOpenPositions) || 0;
  const thr = v.tierWinRatePct || '?';
  const cell = (k: Key) => (
    <div>
      <div className="flex items-center gap-1">
        <input aria-label={k} className={inputCls} inputMode="decimal" value={v[k]} onChange={e => setV({ ...v, [k]: e.target.value })} />
        <span className="text-sm text-muted">%</span>
      </div>
      {errors[k] && <div className="mt-1 text-xs text-down">{errors[k]}</div>}
    </div>
  );

  return (
    <Card title="Tiered sizing" action={<Button variant="primary" disabled={!dirty} busy={busy === 'save'} onClick={save}>Save</Button>}>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        {active
          ? <><Badge color="green">Active</Badge><span className="text-muted">New positions are sized with these numbers.</span></>
          : <>
              <Badge color="gray">Not active</Badge>
              <span className="text-muted">The copy sizing mode below is set to something else.</span>
              <Button busy={busy === 'use'} disabled={busy !== null} onClick={() => put('use', { sizingMode: 'tiered' }, 'New positions now use tiered sizing')}>Use tiered sizing</Button>
            </>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="mb-1 block text-muted">&ldquo;Busy&rdquo; from this many open copies</span>
          <input aria-label="tierOpenPositions" className={inputCls} inputMode="numeric" value={v.tierOpenPositions} onChange={e => setV({ ...v, tierOpenPositions: e.target.value })} />
          {errors.tierOpenPositions && <span className="mt-1 block text-xs text-down">{errors.tierOpenPositions}</span>}
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted">Win-rate threshold (%)</span>
          <input aria-label="tierWinRatePct" className={inputCls} inputMode="decimal" value={v.tierWinRatePct} onChange={e => setV({ ...v, tierWinRatePct: e.target.value })} />
          {errors.tierWinRatePct && <span className="mt-1 block text-xs text-down">{errors.tierWinRatePct}</span>}
        </label>
      </div>
      <div className="mt-4 grid grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)] items-start gap-2 text-sm">
        <div />
        <div className="font-medium">Win rate {thr}% or more</div>
        <div className="font-medium">Below {thr}% or unknown</div>
        <div className="pt-2 text-muted">Fewer than {n || '?'} open{baseSelect('tierBase')}</div>
        {cell('tierHighPct')}
        {cell('tierLowPct')}
        <div className="pt-2 text-muted">{n || '?'} or more open{baseSelect('tierBusyBase')}</div>
        {cell('tierBusyPct')}
        {cell('tierBusyLowPct')}
      </div>
      <p className="mt-3 text-xs text-muted">
        Each new position&rsquo;s size (its value, before leverage) is the percentage in its row and column, taken of your whole
        balance (your account value) or of what&rsquo;s left (your account value minus the value of your open positions), as
        chosen for that row. &ldquo;Open&rdquo; counts the copies you hold when the trade arrives. The win rate is the
        trader&rsquo;s Invo win rate shown on their page; traders with no closed trades count as below the threshold. Max
        position size, the risk limits and the minimum trade size still apply. Adds to an open position keep following the
        trader as before.
      </p>
    </Card>
  );
}
