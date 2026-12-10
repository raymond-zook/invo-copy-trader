'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Shell } from '@/components/shell';
import { Badge, Button, Card, Empty, ErrorBox, Side, Stat, Status, Tabs, pnlTone, useAction, useConfirm, useToast } from '@/components/ui';
import { useApi } from '@/lib/hooks';
import { ago, api, duration, fmtNum, fmtUsd } from '@/lib/api';
import { Avatar } from '@/components/avatar';

const toneCls = (v: number | null | undefined) => (pnlTone(v) === 'up' ? 'text-up' : pnlTone(v) === 'down' ? 'text-down' : '');
const signed = (v: number) => `${v > 0 ? '+' : ''}${fmtUsd(v)}`;
/** a price to sensible precision: 6 significant digits from 1 up (58,571.9), else up to 6 decimals (0.002751) */
const fmtPx = (v: number | null | undefined) => (v === null || v === undefined ? '—'
  : new Intl.NumberFormat('en-US', Math.abs(v) >= 1 ? { maximumSignificantDigits: 6 } : { maximumFractionDigits: 6 }).format(v));

/** Totals of the per-copy estimates (copies without a current price are left out and counted). */
function ValueSummary({ items }: { items: any[] }) {
  const est = items.map(p => p.estimate).filter(Boolean);
  if (!est.length) return null;
  const sum = (k: string) => est.reduce((a: number, e: any) => a + e[k], 0);
  const missing = items.length - est.length;
  return (
    <div className="mb-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Value now (all open copies)" value={fmtUsd(sum('value'))} sub={`entry value ${fmtUsd(sum('entryValue'))}`} />
        <Stat label="Margin in use" value={fmtUsd(sum('margin'))} sub="put up at entry" />
        <Stat label="Back if all closed now" value={`≈ ${fmtUsd(sum('back'))}`} sub={`after ~${fmtUsd(sum('closeFee'))} closing fees`} />
        <Stat label="Net if all closed now" value={`≈ ${signed(sum('net'))}`} tone={pnlTone(sum('net'))} sub="P&L after all fees" />
      </div>
      <p className="mt-1 text-xs text-muted">
        Estimates at the current mid price; a real close fills at the bid or ask, so it can differ slightly.
        {missing > 0 && ` ${missing} cop${missing === 1 ? 'y has' : 'ies have'} no current price and ${missing === 1 ? 'is' : 'are'} not included.`}
      </p>
    </div>
  );
}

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
      {tab === 'open' && data && <ValueSummary items={data.items} />}
      <div className="grid gap-3 lg:grid-cols-2">
        {data?.items.map((p: any) => {
          const net = p.realized_pnl - p.fees;
          return (
            <div key={p.id} className="rounded-xl border border-line bg-panel p-4">
              <div className="flex items-start justify-between gap-2">
                <Link href={`/position/?id=${p.id}`} className="flex items-center gap-2 text-base font-semibold hover:text-accent"><Side direction={p.direction} />{p.coin}</Link>
                <div className="flex flex-wrap justify-end gap-1"><Status s={p.status} />{p.management === 'manual_review' && <Badge color="amber">manual review</Badge>}<Badge>{p.mode}</Badge></div>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">copied from <Link className="inline-flex items-center gap-1.5 text-accent" href={`/trader/?id=${p.trader_id}`}><Avatar traderId={p.trader_id} name={p.username} v={p.avatar_v} color={p.avatar_color} size={18} />{p.username ?? p.invo_user_id}</Link> · source <Status s={p.source_status} /></div>
              <div className="num mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3">
                <div><span className="text-muted">Size </span>{fmtNum(p.size)}</div>
                <div><span className="text-muted">Lev </span>{fmtNum(p.leverage, 1)}x <span className="text-muted">(src {fmtNum(p.source_leverage, 1)}x)</span></div>
                <div><span className="text-muted">Entry </span>{fmtNum(p.entry_price, 6)}</div>
                <div><span className="text-muted">Src entry </span>{fmtNum(p.source_entry_price, 6)}</div>
                {tab === 'open' && <div><span className="text-muted">Mark </span>{fmtNum(p.mark_price, 6)}</div>}
                {tab === 'open' && <div><span className="text-muted">uPnL </span><span className={pnlTone(p.unrealized_pnl) === 'up' ? 'text-up' : pnlTone(p.unrealized_pnl) === 'down' ? 'text-down' : ''}>{fmtUsd(p.unrealized_pnl)}</span></div>}
                {tab === 'open' && p.estimate && <>
                  <div title="Position size × current price"><span className="text-muted">Value now </span>{fmtUsd(p.estimate.value)} <span className={toneCls(p.estimate.priceChangePct * (p.direction === 'long' ? 1 : -1))}>({p.estimate.priceChangePct > 0 ? '+' : ''}{p.estimate.priceChangePct.toFixed(2)}%)</span></div>
                  <div title="Margin put up at entry (entry value ÷ leverage)"><span className="text-muted">Margin </span>{fmtUsd(p.estimate.margin)}</div>
                  <div title={`Margin ${fmtUsd(p.estimate.margin)} + unrealised P&L ${fmtUsd(p.unrealized_pnl)} − closing fee ~${fmtUsd(p.estimate.closeFee)}`}><span className="text-muted">Back if closed ≈ </span>{fmtUsd(p.estimate.back)}</div>
                  <div className="col-span-2 sm:col-span-3" title="Realised so far + unrealised − fees paid − closing fee"><span className="text-muted">Net if closed now ≈ </span><span className={toneCls(p.estimate.net)}>{signed(p.estimate.net)}</span> <span className="text-muted">(after ~{fmtUsd(p.estimate.closeFee)} closing fee; entry value {fmtUsd(p.estimate.entryValue)})</span></div>
                </>}
                {tab === 'open' && p.liquidation && (
                  <div className="col-span-2 sm:col-span-3" title="Hyperliquid's liquidation price for this coin's position, and how far the price is from it now">
                    <span className="text-muted">Liquidation </span>{fmtPx(p.liquidation.price)}{' '}
                    <span className={p.liquidation.distancePct <= (data?.liquidationWarningPct ?? 3) ? 'text-down' : 'text-muted'}>({Math.max(0, p.liquidation.distancePct).toFixed(2)}% away{p.liquidation.distancePct <= (data?.liquidationWarningPct ?? 3) ? ': close' : ''})</span>
                  </div>
                )}
                <div><span className="text-muted">Realised </span><span className={pnlTone(net) === 'up' ? 'text-up' : pnlTone(net) === 'down' ? 'text-down' : ''}>{fmtUsd(net)}</span></div>
                {tab === 'closed' && p.result?.returnPct != null && (
                  <div title="Net result after fees ÷ the margin put up (entry value ÷ leverage)"><span className="text-muted">Return </span><span className={toneCls(p.result.returnPct)}>{p.result.returnPct > 0 ? '+' : ''}{p.result.returnPct.toFixed(1)}%</span> <span className="text-muted">on {fmtUsd(p.result.margin)}</span></div>
                )}
                <div><span className="text-muted">Open for </span>{duration(p.opened_at, p.closed_at)}</div>
                <div><span className="text-muted">Synced </span>{ago(p.last_synced_at)}</div>
                {tab === 'open' && <div className="col-span-2 sm:col-span-3"><span className="text-muted">Exchange position </span>{p.exchange ? `${fmtNum(p.exchange.szi)} ${p.coin} @ ${fmtNum(p.exchange.entryPx, 6)} (${p.exchange.leverageType} ${p.exchange.leverage}x) · liq ${fmtPx(p.exchange.liquidationPx)}` : <span className="text-down">none on exchange</span>}</div>}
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
