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
  const { data, error } = useApi<any>(id ? `/signals/${id}` : null);
  const s = data?.signal; const d = data?.decision;
  return (
    <Shell title={s ? `Signal #${s.id}` : 'Signal'}>
      <ErrorBox error={error} />
      {s && (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <Card title="Source event">
              <KV rows={[
                ['Event', s.event_type], ['Status', <Status key="s" s={s.status} />], ['Coin', s.coin], ['Direction', <Side key="d" direction={s.direction} />],
                ['Leverage', s.source_leverage ? `${fmtNum(s.source_leverage, 1)}x` : '—'], ['Entry price', fmtNum(s.source_entry_price, 6)], ['Closing price', fmtNum(s.source_closing_price, 6)],
                ['Size (before → after)', `${fmtNum(s.source_size_before)} → ${fmtNum(s.source_size)}`], ['Verified trade', s.verified ? 'yes' : 'no'], ['Signal time', fmtTime(s.signal_time)],
                ['Detected', fmtTime(s.detected_at)], ['Origin', s.origin], ['Trader', s.invo_user_id], ['Portfolio', s.portfolio_id ?? '—'], ['Base ID', s.source_base_id],
                ['baseShortId', s.source_base_short_id ?? '—'], ['Post / update', `${s.source_post_id ?? '—'} / ${s.source_update_id ?? '—'}`], ['Event key', s.source_event_key],
              ]} />
              {s.status_reason && <p className="mt-3 rounded-md bg-panel-2 p-2 text-sm">{s.status_reason}</p>}
            </Card>
            <Card title="Copy decision">
              {!d ? <p className="text-sm text-muted">No decision recorded.</p> : (
                <div className="space-y-3 text-sm">
                  <div className="flex items-center gap-2"><Badge color={d.decision === 'accept' ? 'green' : d.decision === 'reject' ? 'gray' : 'amber'}>{d.decision}</Badge><span className="text-muted">{(d.reasons ?? []).join('; ')}</span></div>
                  {d.deviations?.length > 0 && <div className="rounded-md border border-warn/40 bg-warn/10 p-2 text-xs text-warn">Deviations from source: {d.deviations.join('; ')}</div>}
                  {d.sizing?.steps && (<div><div className="mb-1 text-xs font-semibold text-muted">Sizing calculation</div><table className="num w-full text-xs"><tbody>{d.sizing.steps.map((st: any, i: number) => <tr key={i} className="border-t border-line/50"><td className="py-0.5 text-muted">{st.step}</td><td className="text-right">{String(st.value)}{st.note ? ` (${st.note})` : ''}</td></tr>)}</tbody></table></div>)}
                  {d.risk_checks && (<div><div className="mb-1 text-xs font-semibold text-muted">Risk checks</div>{d.risk_checks.map((c: any) => <div key={c.rule} className="flex justify-between gap-2 border-t border-line/50 py-0.5 text-xs"><span>{c.rule}</span><span className={c.passed ? 'text-up' : 'text-down'}>{c.message}</span></div>)}</div>)}
                </div>
              )}
            </Card>
          </div>
          <Card title="Timeline">
            {data.events.map((e: any) => <div key={e.id} className="flex flex-wrap justify-between gap-2 border-t border-line py-1.5 text-xs first:border-0"><span>{fmtTime(e.created_at)} · {e.from_status ?? '∅'} → <b>{e.to_status}</b></span><span className="text-muted">{e.message}</span></div>)}
          </Card>
          <Card title="Orders & executions">
            {data.orders.map((o: any) => <div key={o.id} className="num flex flex-wrap justify-between gap-2 border-t border-line py-1.5 text-xs first:border-0"><span>{o.purpose} {o.side} {fmtNum(o.size)} {o.coin} · limit {fmtNum(o.limit_price, 6)} · reduce-only {o.reduce_only ? 'yes' : 'no'}</span><span><Status s={o.status} /> {fmtNum(o.filled_size)} @ {fmtNum(o.avg_fill_price, 6)}{o.error ? ` · ${o.error}` : ''}</span></div>)}
            {data.executions.map((e: any) => <div key={e.id} className="num mt-2 rounded-md bg-panel-2 p-2 text-xs">Execution: {e.action} <Status s={e.outcome} /> {fmtNum(e.executed_size)}/{fmtNum(e.intended_size)} @ {fmtNum(e.avg_price, 6)} · slippage {e.slippage_bps ?? '—'} bp · fees {fmtUsd(Number(e.fees), 4)}{e.latency_ms ? ` · ${(e.latency_ms / 1000).toFixed(1)}s after signal` : ''}{e.notes ? ` · ${e.notes}` : ''}</div>)}
            {data.orders.length === 0 && <p className="text-sm text-muted">No orders were sent for this signal.</p>}
          </Card>
          {s.raw && <Card title="Raw Invo payload"><pre className="max-h-80 overflow-auto text-[11px] text-muted">{JSON.stringify(s.raw, null, 2)}</pre></Card>}
          {data.orders[0]?.position_id && <Link className="text-sm text-accent" href={`/position/?id=${data.orders[0].position_id}`}>open position →</Link>}
        </>
      )}
    </Shell>
  );
}
export default function Page() { return <Suspense><Detail /></Suspense>; }
