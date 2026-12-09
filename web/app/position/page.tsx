'use client';
import Link from 'next/link';
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { Shell } from '@/components/shell';
import { Badge, Card, ErrorBox, KV, Side, Status } from '@/components/ui';
import { useApi } from '@/lib/hooks';
import { fmtNum, fmtTime, fmtUsd } from '@/lib/api';

function Detail() {
  const id = useSearchParams().get('id');
  const { data, error } = useApi<any>(id ? `/positions/${id}` : null, { refreshMs: 15000 });
  const p = data?.position; const s = p?.source;
  return (
    <Shell title={p ? `${p.coin} ${p.direction}` : 'Position'}>
      <ErrorBox error={error} />
      {p && (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <Card title="Source trade (trader)">
              <KV rows={[
                ['Trader', <Link key="t" className="text-accent" href={`/trader/?id=${p.trader_id}`}>{p.username ?? p.invo_user_id}</Link>],
                ['Direction', <Side key="d" direction={s.direction} />], ['Status', <Status key="s" s={s.status} />],
                ['Entry price', fmtNum(s.entry_price, 6)], ['Leverage', `${fmtNum(s.leverage, 1)}x`], ['Size', fmtNum(s.last_size)],
                ['Closing price', fmtNum(s.closing_price, 6)], ['Opened', fmtTime(s.opened_at)], ['Closed', fmtTime(s.closed_at)],
                ['Portfolio ID', s.portfolio_id ?? '—'], ['Base ID', s.base_id], ['baseShortId (trader)', s.base_short_id ?? '—'], ['Initial update ID', s.initial_update_id ?? '—'],
              ]} />
            </Card>
            <Card title="Your copy">
              <KV rows={[
                ['Mode', <Badge key="m">{p.mode}</Badge>], ['Status', <Status key="s" s={p.status} />], ['Direction', <Side key="d" direction={p.direction} />],
                ['Entry price (avg)', fmtNum(p.entry_price, 6)], ['Mark', fmtNum(data.markPrice, 6)], ['Leverage', `${fmtNum(p.leverage, 1)}x`], ['Size', fmtNum(p.size)],
                ['Size ratio (ours/source)', fmtNum(p.size_ratio, 6)], ['Sizing mode', p.sizing_mode ?? '—'], ['Realised P&L', fmtUsd(Number(p.realized_pnl))], ['Fees', fmtUsd(Number(p.fees), 4)],
                ['Opened', fmtTime(p.opened_at)], ['Closed', fmtTime(p.closed_at)], ['Invo record', <Status key="i" s={p.invo_record_status} />],
                ['Invo position record', p.invo_position_record_id ?? '—'],
              ]} />
              {p.invo_record_error && <p className="mt-2 text-xs text-warn">{p.invo_record_error}</p>}
            </Card>
          </div>
          {data.invoReports?.length > 0 && (
            <Card title="Reported to Invo">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[480px] text-xs">
                  <thead className="text-left text-muted"><tr><th className="py-1">Time</th><th>Change</th><th>Sent as</th><th>Result</th></tr></thead>
                  <tbody>{data.invoReports.map((r: any) => (
                    <tr key={r.id} className="border-t border-line align-top">
                      <td className="py-1.5">{fmtTime(r.created_at)}</td><td>{r.kind}</td><td className="font-mono">{r.endpoint}</td>
                      <td>{r.ok ? <span className="text-up">accepted</span> : <span className="text-down">failed{r.http_status ? ` (${r.http_status})` : ''}{r.error ? `: ${r.error}` : ''}</span>}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </Card>
          )}
          <Card title="Signals & decisions">
            {data.signals.map((g: any) => (
              <details key={g.id} className="border-t border-line py-2 first:border-0">
                <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm"><b>#{g.id}</b><span>{g.event_type}</span><Status s={g.status} /><span className="text-xs text-muted">{fmtTime(g.signal_time)}</span></summary>
                <div className="mt-2 space-y-2 text-xs">
                  {g.status_reason && <p className="text-muted">{g.status_reason}</p>}
                  {g.deviations?.length > 0 && <p className="text-warn">Deviations: {g.deviations.join('; ')}</p>}
                  {g.sizing?.steps && <table className="num w-full"><tbody>{g.sizing.steps.map((st: any, i: number) => <tr key={i} className="border-t border-line/50"><td className="py-0.5 text-muted">{st.step}</td><td className="text-right">{String(st.value)}{st.note ? ` (${st.note})` : ''}</td></tr>)}</tbody></table>}
                  <Link href={`/signal/?id=${g.id}`} className="text-accent">full audit trail →</Link>
                </div>
              </details>
            ))}
          </Card>
          <Card title="Orders">
            <div className="overflow-x-auto">
              <table className="num w-full min-w-[640px] text-xs">
                <thead className="text-left text-muted"><tr><th className="py-1">Time</th><th>Purpose</th><th>Side</th><th>Size</th><th>Limit</th><th>Filled</th><th>Avg</th><th>Fee</th><th>R/O</th><th>Status</th></tr></thead>
                <tbody>{data.orders.map((o: any) => (
                  <tr key={o.id} className="border-t border-line" title={o.error ?? o.cloid}>
                    <td className="py-1.5">{fmtTime(o.created_at)}</td><td>{o.purpose}</td><td>{o.side}</td><td>{fmtNum(o.size)}</td><td>{fmtNum(o.limit_price, 6)}</td>
                    <td>{fmtNum(o.filled_size)}</td><td>{fmtNum(o.avg_fill_price, 6)}</td><td>{fmtNum(o.fee, 4)}</td><td>{o.reduce_only ? 'yes' : 'no'}</td><td><Status s={o.status} /></td>
                  </tr>))}</tbody>
              </table>
            </div>
          </Card>
          <Card title="Position updates">
            {data.updates.map((u: any) => (
              <div key={u.id} className="num flex flex-wrap justify-between gap-2 border-t border-line py-1.5 text-xs first:border-0">
                <span>{fmtTime(u.created_at)} · <b>{u.kind}</b>{u.note ? ` · ${u.note}` : ''}</span>
                <span>{fmtNum(u.size_before)} → {fmtNum(u.size_after)} @ {fmtNum(u.price, 6)}{u.realized_pnl !== null ? ` · P&L ${fmtUsd(Number(u.realized_pnl))}` : ''}</span>
              </div>
            ))}
          </Card>
        </>
      )}
    </Shell>
  );
}
export default function Page() { return <Suspense><Detail /></Suspense>; }
