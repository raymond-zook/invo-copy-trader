'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Shell } from '@/components/shell';
import { Badge, Button, Card, Empty, ErrorBox, Side, Status, Tabs, pnlTone, useAction, useConfirm, useToast } from '@/components/ui';
import { useApi } from '@/lib/hooks';
import { ago, api, duration, fmtNum, fmtUsd } from '@/lib/api';

export default function Positions() {
  const [tab, setTab] = useState<'open' | 'closed'>('open');
  const { data, error, reload } = useApi<any>(`/positions?status=${tab}`, { refreshMs: 10000 });
  const rec = useApi<any>('/system/health', { refreshMs: 15000 });
  const { toast, toastEl } = useToast();
  const { busy, run } = useAction(toast);
  const { confirm, dialog } = useConfirm();

  const close = async (p: any) => {
    if (!(await confirm(`Close ${p.direction} ${p.coin}?`, `Closes ${fmtNum(p.size)} ${p.coin} with a reduce-only market order (max slippage from settings). This cannot be undone.`, { danger: true, confirmLabel: 'Close position' }))) return;
    await run(`c:${p.id}`, () => api(`/positions/${p.id}/close`, { method: 'POST', body: { confirm: true } }), 'Close submitted');
    void reload();
  };
  const review = async (p: any, action: 'resume_auto' | 'mark_closed') => {
    const msg = action === 'resume_auto' ? 'Return this position to automatic management (it will mirror the trader again)?' : 'Mark this position as closed WITHOUT sending any order? Only do this if it no longer exists on Hyperliquid.';
    if (!(await confirm('Resolve review', msg, { danger: action === 'mark_closed' }))) return;
    await run(`r:${p.id}`, () => api(`/positions/${p.id}/review`, { method: 'POST', body: { action, confirm: true } }), 'Updated');
    void reload();
  };
  const r = rec.data?.reconcile;
  return (
    <Shell title="Positions">
      {dialog}{toastEl}
      {r && !r.ok && (
        <Card title="Reconciliation problem">
          <p className="mb-2 text-sm text-down">{r.error ?? 'Stored copies do not match the exchange. New entries are blocked until resolved.'}</p>
          {r.coins?.filter((c: any) => c.status === 'mismatch').map((c: any) => (
            <div key={c.coin} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 text-sm">
              <span><b>{c.coin}</b> app {fmtNum(c.expected)} vs exchange {fmtNum(c.actual)}</span>
              <Button variant="warn" busy={busy === `a:${c.coin}`} onClick={async () => { if (await confirm('Adopt exchange size', `Scale the app's ${c.coin} copies to the exchange size (${c.actual})? No orders are sent.`)) await run(`a:${c.coin}`, () => api('/control/reconcile/adopt', { method: 'POST', body: { coin: c.coin, confirm: true } }), 'Adopted').then(() => { void reload(); void rec.reload(); }); }}>Adopt exchange size</Button>
            </div>
          ))}
          <Button className="mt-2" busy={busy === 'rec'} onClick={() => run('rec', () => api('/control/reconcile', { method: 'POST' }), 'Reconciled').then(() => { void reload(); void rec.reload(); })}>Re-run reconciliation</Button>
        </Card>
      )}
      <Tabs value={tab} onChange={setTab} items={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]} />
      <ErrorBox error={error ?? data?.exchangeError ?? null} />
      {data && data.items.length === 0 && <Empty>No {tab} copied positions ({data.mode}).</Empty>}
      <div className="grid gap-3 lg:grid-cols-2">
        {data?.items.map((p: any) => {
          const net = p.realized_pnl - p.fees;
          return (
            <div key={p.id} className="rounded-xl border border-line bg-panel p-4">
              <div className="flex items-start justify-between gap-2">
                <Link href={`/position/?id=${p.id}`} className="flex items-center gap-2 text-base font-semibold hover:text-accent"><Side direction={p.direction} />{p.coin}</Link>
                <div className="flex flex-wrap justify-end gap-1"><Status s={p.status} />{p.management === 'manual_review' && <Badge color="amber">manual review</Badge>}<Badge>{p.mode}</Badge></div>
              </div>
              <div className="mt-1 text-xs text-muted">copied from <Link className="text-accent" href={`/trader/?id=${p.trader_id}`}>{p.username ?? p.invo_user_id}</Link> · source <Status s={p.source_status} /></div>
              <div className="num mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3">
                <div><span className="text-muted">Size </span>{fmtNum(p.size)}</div>
                <div><span className="text-muted">Lev </span>{fmtNum(p.leverage, 1)}x <span className="text-muted">(src {fmtNum(p.source_leverage, 1)}x)</span></div>
                <div><span className="text-muted">Entry </span>{fmtNum(p.entry_price, 6)}</div>
                <div><span className="text-muted">Src entry </span>{fmtNum(p.source_entry_price, 6)}</div>
                {tab === 'open' && <div><span className="text-muted">Mark </span>{fmtNum(p.mark_price, 6)}</div>}
                {tab === 'open' && <div><span className="text-muted">uPnL </span><span className={pnlTone(p.unrealized_pnl) === 'up' ? 'text-up' : pnlTone(p.unrealized_pnl) === 'down' ? 'text-down' : ''}>{fmtUsd(p.unrealized_pnl)}</span></div>}
                <div><span className="text-muted">Realised </span><span className={pnlTone(net) === 'up' ? 'text-up' : pnlTone(net) === 'down' ? 'text-down' : ''}>{fmtUsd(net)}</span></div>
                <div><span className="text-muted">Open for </span>{duration(p.opened_at, p.closed_at)}</div>
                <div><span className="text-muted">Synced </span>{ago(p.last_synced_at)}</div>
                {tab === 'open' && <div className="col-span-2 sm:col-span-3"><span className="text-muted">Exchange position </span>{p.exchange ? `${fmtNum(p.exchange.szi)} ${p.coin} @ ${fmtNum(p.exchange.entryPx, 6)} (${p.exchange.leverageType} ${p.exchange.leverage}x) · liq ${fmtNum(p.exchange.liquidationPx, 6)}` : <span className="text-down">none on exchange</span>}</div>}
                {tab === 'closed' && p.close_reason && <div className="col-span-2"><span className="text-muted">Reason </span>{p.close_reason.replace(/_/g, ' ')}</div>}
              </div>
              {tab === 'open' && (
                <div className="mt-3 flex flex-wrap justify-end gap-2">
                  {(p.status === 'needs_review' || p.management === 'manual_review') && <>
                    <Button variant="ghost" busy={busy === `r:${p.id}`} onClick={() => review(p, 'resume_auto')}>Resume auto</Button>
                    <Button variant="ghost" onClick={() => review(p, 'mark_closed')}>Mark closed</Button>
                  </>}
                  {['open', 'needs_review'].includes(p.status) && <Button variant="danger" busy={busy === `c:${p.id}`} onClick={() => close(p)}>Close</Button>}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {tab === 'open' && data?.unmanagedExchangePositions?.length > 0 && (
        <Card title="Exchange positions not managed by this app">
          <p className="mb-2 text-xs text-muted">Opened outside the app. Never touched automatically; new copies on these coins are blocked.</p>
          {data.unmanagedExchangePositions.map((x: any) => (
            <div key={x.coin} className="num flex justify-between border-t border-line py-2 text-sm"><span>{x.coin}</span><span>{fmtNum(x.szi)} @ {fmtNum(x.entryPx, 6)} · uPnL {fmtUsd(x.unrealizedPnl)}</span></div>
          ))}
        </Card>
      )}
    </Shell>
  );
}
