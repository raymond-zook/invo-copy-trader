'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Shell } from '@/components/shell';
import { Card, Empty, ErrorBox, Side, Status, Tabs, pnlTone } from '@/components/ui';
import { useApi } from '@/lib/hooks';
import { fmtNum, fmtTime, fmtUsd } from '@/lib/api';

const SIGNAL_FILTERS = ['', 'executed', 'rejected', 'failed', 'needs_review', 'partially_executed', 'ignored', 'detected'];

export default function History() {
  const [tab, setTab] = useState<'exec' | 'signals' | 'orders'>('exec');
  const [sf, setSf] = useState('');
  const ex = useApi<any[]>(tab === 'exec' ? '/history?limit=200' : null, { refreshMs: 20000 });
  const sg = useApi<any[]>(tab === 'signals' ? `/signals?limit=200${sf ? `&status=${sf}` : ''}` : null, { refreshMs: 20000 });
  const od = useApi<any[]>(tab === 'orders' ? '/orders?limit=200' : null, { refreshMs: 20000 });
  return (
    <Shell title="History">
      <Tabs value={tab} onChange={setTab} items={[{ value: 'exec', label: 'Executions' }, { value: 'signals', label: 'All signals' }, { value: 'orders', label: 'Orders' }]} />
      {tab === 'exec' && (
        <Card>
          <ErrorBox error={ex.error} />
          {ex.data?.length === 0 && <Empty>No executions yet.</Empty>}
          <div className="divide-y divide-line">
            {ex.data?.map(e => (
              <Link key={e.id} href={`/signal/?id=${e.signal_id}`} className="block py-2.5 hover:bg-white/5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="flex items-center gap-2"><Side direction={e.direction} /><b>{e.coin}</b><span className="text-muted">{e.action}</span><Status s={e.outcome} /><span className="text-xs text-muted">{e.mode}</span></span>
                  <span className="text-xs text-muted">{fmtTime(e.started_at)}</span>
                </div>
                <div className="num mt-1 grid grid-cols-2 gap-x-4 text-xs sm:grid-cols-4">
                  <span><span className="text-muted">Signal </span>{fmtNum(e.reference_price, 6)}{e.source_leverage ? ` · ${fmtNum(e.source_leverage, 1)}x` : ''}</span>
                  <span><span className="text-muted">Filled </span>{fmtNum(e.executed_size)}/{fmtNum(e.intended_size)} @ {fmtNum(e.avg_price, 6)}</span>
                  <span><span className="text-muted">Slippage </span>{e.slippage_bps === null ? '—' : `${fmtNum(e.slippage_bps, 1)} bp`} · <span className="text-muted">fees </span>{fmtUsd(Number(e.fees), 4)}</span>
                  <span><span className="text-muted">P&L </span><span className={pnlTone(Number(e.realized_pnl)) === 'up' ? 'text-up' : pnlTone(Number(e.realized_pnl)) === 'down' ? 'text-down' : ''}>{e.realized_pnl === null ? '—' : fmtUsd(Number(e.realized_pnl))}</span>{e.latency_ms ? ` · ${(e.latency_ms / 1000).toFixed(1)}s` : ''}</span>
                </div>
                <div className="mt-0.5 text-xs text-muted">{e.username ?? e.invo_user_id}{e.notes ? ` · ${e.notes}` : ''}</div>
              </Link>
            ))}
          </div>
        </Card>
      )}
      {tab === 'signals' && (
        <Card action={<select className="rounded-md border border-line bg-bg px-2 py-1 text-xs" value={sf} onChange={e => setSf(e.target.value)}>{SIGNAL_FILTERS.map(s => <option key={s} value={s}>{s || 'all statuses'}</option>)}</select>} title="Detected signals">
          <ErrorBox error={sg.error} />
          {sg.data?.length === 0 && <Empty>No signals.</Empty>}
          <div className="divide-y divide-line">
            {sg.data?.map(s => (
              <Link key={s.id} href={`/signal/?id=${s.id}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm hover:bg-white/5">
                <span className="flex items-center gap-2"><span className="text-xs text-muted">#{s.id}</span><Side direction={s.direction} /><b>{s.coin}</b><span className="text-muted">{s.event_type}</span><Status s={s.status} /></span>
                <span className="w-full truncate text-xs text-muted sm:w-auto sm:max-w-[55%]">{s.username ?? s.invo_user_id} · {s.status_reason ?? fmtTime(s.detected_at)}</span>
              </Link>
            ))}
          </div>
        </Card>
      )}
      {tab === 'orders' && (
        <Card>
          <ErrorBox error={od.error} />
          <div className="overflow-x-auto">
            <table className="num w-full min-w-[720px] text-xs">
              <thead className="text-left text-muted"><tr><th className="py-1">Time</th><th>Mode</th><th>Coin</th><th>Purpose</th><th>Side</th><th>Size</th><th>Filled</th><th>Avg</th><th>R/O</th><th>Status</th><th>Error</th></tr></thead>
              <tbody>{od.data?.map(o => (
                <tr key={o.id} className="border-t border-line">
                  <td className="py-1.5">{fmtTime(o.created_at)}</td><td>{o.mode}</td><td>{o.coin}</td><td>{o.purpose}</td><td>{o.side}</td><td>{fmtNum(o.size)}</td><td>{fmtNum(o.filled_size)}</td>
                  <td>{fmtNum(o.avg_fill_price, 6)}</td><td>{o.reduce_only ? 'yes' : 'no'}</td><td><Status s={o.status} /></td><td className="max-w-48 truncate text-down" title={o.error ?? ''}>{o.error ?? ''}</td>
                </tr>))}</tbody>
            </table>
          </div>
        </Card>
      )}
    </Shell>
  );
}
