'use client';
import Link from 'next/link';
import { Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Shell } from '@/components/shell';
import { Badge, Button, Card, Empty, ErrorBox, Field, KV, Side, Stat, Status, inputCls, pnlTone, useAction, useToast } from '@/components/ui';
import { UnfollowDialog } from '@/components/trader-actions';
import { useApi, useDraft } from '@/lib/hooks';
import { PortfolioChoice } from '@/components/portfolio-choice';
import { Avatar } from '@/components/avatar';
import { TraderVsCopies } from '@/components/trader-vs-copies';
import { ago, api, duration, fmtNum, fmtPct, fmtTime, fmtUsd } from '@/lib/api';

function Overrides({ trader, onSaved, toast }: { trader: any; onSaved: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const fromServer = useMemo(() => trader.settings_override ?? {}, [trader.settings_override]);
  const [o, setO, saved] = useDraft<Record<string, any>>(fromServer); // edits survive reloads until saved
  const set = (k: string, v: string, kind: 'num' | 'str' | 'list' = 'num') =>
    setO(x => { const y = { ...x }; if (v === '') delete y[k]; else y[k] = kind === 'num' ? Number(v) : kind === 'list' ? v.split(',').map(s => s.trim().toUpperCase()).filter(Boolean) : v; return y; });
  const save = async () => {
    const sent = o;
    try { await api(`/traders/${trader.id}/settings`, { method: 'PATCH', body: { override: sent } }); saved(sent); toast('Per-trader settings saved'); onSaved(); }
    catch (e) { toast((e as Error).message, 'err'); }
  };
  const num = (k: string, label: string, hint?: string) => (
    <Field label={label} hint={hint}><input className={inputCls} inputMode="decimal" value={o[k] ?? ''} placeholder="global default" onChange={e => set(k, e.target.value)} /></Field>
  );
  return (
    <Card title="Copy settings for this trader" action={<Button variant="primary" onClick={save}>Save</Button>}>
      <label className="mb-3 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={trader.copy_enabled !== false} onChange={async e => { await api(`/traders/${trader.id}/settings`, { method: 'PATCH', body: { copyEnabled: e.target.checked } }); onSaved(); }} />
        Copy new trades from this trader
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Sizing mode"><select className={inputCls} value={o.sizingMode ?? ''} onChange={e => set('sizingMode', e.target.value, 'str')}>
          <option value="">global default</option><option value="tiered">Tiered (Settings numbers)</option><option value="fixed_usd">Fixed USD</option><option value="pct_account">% of account</option><option value="multiplier">Multiplier</option><option value="proportional">Proportional equity</option>
        </select></Field>
        {num('fixedUsd', 'Fixed USD notional')}
        {num('pctAccount', '% of account equity')}
        {num('multiplier', 'Size multiplier')}
        {num('proportionalPct', 'Proportional scale %')}
        {num('maxLeverage', 'Max leverage')}
        {num('maxPositionUsd', 'Max position (USD)')}
        {num('maxExposureUsd', 'Max total exposure to this trader (USD)', 'Wins over the per-trader limit and the win-rate limit in Settings.')}
        {num('maxOpenCopies', 'Max open copies of this trader at once', 'Applies even when the Settings default is off.')}
        <Field label="Allowed assets (comma separated)"><input className={inputCls} value={(o.allowedAssets ?? []).join(', ')} onChange={e => set('allowedAssets', e.target.value, 'list')} placeholder="all" /></Field>
        <Field label="Blocked assets"><input className={inputCls} value={(o.blockedAssets ?? []).join(', ')} onChange={e => set('blockedAssets', e.target.value, 'list')} placeholder="none" /></Field>
      </div>
    </Card>
  );
}

function TraderDetail() {
  const id = useSearchParams().get('id');
  const { data, error, reload } = useApi<any>(id ? `/traders/${id}` : null, { refreshMs: 30000 });
  const { toast, toastEl } = useToast();
  const { busy, run } = useAction(toast);
  const [dlg, setDlg] = useState<'unfollow' | 'blacklist' | null>(null);
  const t = data?.trader;
  const s = t?.stats ?? {};
  const followed = t?.follow_status === 'active';
  return (
    <Shell title={t ? (t.username ?? t.invo_user_id) : 'Trader'}>
      {toastEl}
      {dlg && t && <UnfollowDialog trader={{ ...t, open_copies: data.copies.filter((c: any) => ['open', 'opening', 'closing', 'needs_review'].includes(c.status)).length }} mode={dlg} toast={toast} onDone={reload} onClose={() => setDlg(null)} />}
      <ErrorBox error={error} />
      {t && (
        <>
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-4">
              <Avatar traderId={t.id} name={t.username} v={t.avatar_v} color={t.avatar_color} size={64} />
              <div>
                <div className="text-base font-semibold">{t.username ?? 'unknown'}</div>
                <div className="text-xs text-muted">Invo user ID</div><div className="num text-sm break-all">{t.invo_user_id}</div>
                <div className="mt-2 flex flex-wrap gap-1">
                  {followed ? <Badge color={t.follow_source === 'auto' ? 'amber' : t.follow_source === 'invo' ? 'green' : 'blue'}>{t.follow_source === 'auto' ? 'auto-followed' : t.follow_source === 'invo' ? 'imported from your Invo follows' : 'manually followed'}</Badge> : <Badge>not followed</Badge>}
                  {t.blacklist_reason != null && <Badge color="red">blacklisted{t.blacklist_reason ? `: ${t.blacklist_reason}` : ''}</Badge>}
                  {t.qualified === true && <Badge color="green">meets criteria</Badge>}{t.qualified === false && <Badge>does not meet criteria</Badge>}
                </div>
              </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button busy={busy === 'refresh'} onClick={() => run('refresh', () => api('/traders/lookup', { method: 'POST', body: { invoUserId: t.invo_user_id } }), 'Stats refreshed').then(reload)}>Refresh stats</Button>
                {!followed && <Button variant="primary" busy={busy === 'f'} onClick={() => run('f', () => api('/traders/follow', { method: 'POST', body: { invoUserId: t.invo_user_id } }), 'Followed').then(reload)}>Follow</Button>}
                {followed && <Button onClick={() => setDlg('unfollow')}>Unfollow</Button>}
                {t.blacklist_reason == null && <Button variant="ghost" onClick={() => setDlg('blacklist')}>Blacklist</Button>}
              </div>
            </div>
          </Card>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Invo win rate" value={fmtPct(s.winRate)} sub={`${fmtNum(s.wonPositions, 0)}W / ${fmtNum(s.lostPositions, 0)}L · updated ${ago(t.last_evaluated_at)}`} />
            <Stat label="Invo return" value={fmtPct(s.percentChange, 0)} sub={`${fmtNum(s.closedPositions, 0)} closed`} />
            <Stat label="Your copies (net)" value={fmtUsd(data.performance.copied.netPnl)} tone={pnlTone(data.performance.copied.netPnl)} sub={`${data.performance.copied.closed} closed · win ${fmtPct(data.performance.copied.winRate, 0)}`} />
            <Stat label="Observed source trades" value={data.performance.observedSource.closed} sub={`win ${fmtPct(data.performance.observedSource.winRate, 0)} (seen by this app)`} />
          </div>
          {data.comparison && <TraderVsCopies c={data.comparison} />}
          {t.qualification && (
            <Card title="Discovery criteria">
              <div className="grid gap-1 sm:grid-cols-2">
                {t.qualification.map((q: any) => (
                  <div key={q.criterion} className="flex items-center justify-between rounded-md bg-panel-2 px-3 py-1.5 text-sm">
                    <span>{q.criterion}</span><span className="num flex items-center gap-2 text-xs">{String(q.value ?? '—')} / {String(q.threshold)} <Badge color={q.passed ? 'green' : 'red'}>{q.passed ? 'pass' : q.note ?? 'fail'}</Badge></span>
                  </div>
                ))}
              </div>
            </Card>
          )}
          {followed && <PortfolioChoice trader={t} onSaved={reload} toast={toast} />}
          {followed && <Overrides trader={t} onSaved={reload} toast={toast} />}
          <Card title="Copied positions">
            {data.copies.length === 0 ? <Empty>No copied positions.</Empty> : (
              <div className="divide-y divide-line">
                {data.copies.map((c: any) => (
                  <Link key={c.id} href={`/position/?id=${c.id}`} className="flex items-center justify-between gap-2 py-2 text-sm hover:bg-white/5">
                    <span className="flex items-center gap-2"><Side direction={c.direction} /><b>{c.coin}</b><Status s={c.status} /><Badge>{c.mode}</Badge></span>
                    <span className="num text-xs">{fmtNum(c.size)} · {fmtUsd(Number(c.realized_pnl) - Number(c.fees))} · {duration(c.opened_at, c.closed_at)}</span>
                  </Link>
                ))}
              </div>
            )}
          </Card>
          <Card title="Source positions (trader)">
            {data.sourcePositions.length === 0 ? <Empty>None observed yet.</Empty> : (
              <div className="divide-y divide-line">
                {data.sourcePositions.map((sp: any) => (
                  <div key={sp.id} className="flex items-center justify-between gap-2 py-2 text-sm">
                    <span className="flex items-center gap-2"><Side direction={sp.direction} /><b>{sp.coin}</b><Status s={sp.status} /><span className="text-xs text-muted">{fmtNum(sp.leverage, 1)}x</span></span>
                    <span className="num text-xs text-muted">{fmtNum(sp.entry_price, 6)} → {fmtNum(sp.closing_price, 6)} · {fmtTime(sp.opened_at)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Activity (signals)">
            {data.signals.length === 0 ? <Empty>No signals yet.</Empty> : (
              <div className="divide-y divide-line">
                {data.signals.map((g: any) => (
                  <Link key={g.id} href={`/signal/?id=${g.id}`} className="flex items-center justify-between gap-2 py-2 text-sm hover:bg-white/5">
                    <span className="flex items-center gap-2"><Side direction={g.direction} /><b>{g.coin}</b><span className="text-muted">{g.event_type}</span><Status s={g.status} /></span>
                    <span className="max-w-[50%] truncate text-xs text-muted">{g.status_reason ?? fmtTime(g.detected_at)}</span>
                  </Link>
                ))}
              </div>
            )}
          </Card>
        </>
      )}
    </Shell>
  );
}

export default function Page() { return <Suspense><TraderDetail /></Suspense>; }
