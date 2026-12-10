'use client';
import Link from 'next/link';
import { Shell } from '@/components/shell';
import { Badge, Button, Card, Empty, ErrorBox, Side, Stat, Status, pnlTone, useAction, useConfirm, useToast } from '@/components/ui';
import { useApi } from '@/lib/hooks';
import { EquityChart } from '@/components/equity-chart';
import { fmtClock, zoneSuffix } from '@/lib/display';
import { utcMidnight } from '@/lib/tz';
import { ago, api, fmtNum, fmtUsd } from '@/lib/api';

function SyncRow({ label, s }: { label: string; s: any }) {
  const ok = s && !s.lastError;
  return (
    <div className="flex items-center justify-between gap-2 py-1.5 text-sm">
      <span className="text-muted">{label}</span>
      <span className="flex items-center gap-2">
        <span className="text-xs text-muted">{s?.lastSuccessAt ? ago(s.lastSuccessAt) : 'never'}</span>
        {s ? <Badge color={ok ? 'green' : 'red'}>{ok ? 'ok' : `${s.consecutiveFailures ?? 1} fail`}</Badge> : <Badge>—</Badge>}
      </span>
    </div>
  );
}

export default function Overview() {
  const { data, error, reload } = useApi<any>('/overview', { refreshMs: 10000 });
  const { toast, toastEl } = useToast();
  const { busy, run } = useAction(toast);
  const { confirm, dialog } = useConfirm();
  const st = data?.health?.tradingState?.state;
  const acct = data?.account;

  const control = async (key: string, path: string, body?: unknown, msg?: string) => {
    await run(key, () => api(path, { method: 'POST', body: body ?? {} }), msg);
    void reload();
  };

  const emergency = async () => {
    const ok = await confirm('Emergency stop', (
      <div className="space-y-2">
        <p>This immediately stops all new entries and position increases.</p>
        <p>Then, depending on <b>Settings → Risk → Emergency behaviour</b>:</p>
        <ul className="list-disc pl-5">
          <li><b>close_all</b> (default): every <i>copied</i> position is closed with reduce-only market orders.</li>
          <li><b>halt_only</b>: nothing is sent; automatic exits are suspended too — you manage positions on Hyperliquid.</li>
        </ul>
        <p>Positions you opened yourself are never touched. Only “Resume” leaves this state.</p>
      </div>), { danger: true, confirmLabel: 'EMERGENCY STOP' });
    if (ok) await control('em', '/control/emergency-stop', { confirm: true }, 'Emergency stop executed');
  };

  return (
    <Shell title="Overview">
      {dialog}{toastEl}
      <ErrorBox error={error} />
      {data && (
        <>
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge color={data.mode === 'live' ? 'red' : 'blue'}>{data.mode === 'live' ? `LIVE · ${data.hlNetwork}` : 'PAPER TRADING'}</Badge>
                  <Status s={st} />
                  {data.needsReview > 0 && <Link href="/positions/"><Badge color="amber">{data.needsReview} need review</Badge></Link>}
                </div>
                <p className="text-xs text-muted">{data.health?.tradingState?.reason}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {st !== 'running' && st !== 'emergency_stop' && <Button variant="primary" busy={busy === 'start'} onClick={() => control('start', '/control/start', {}, 'Trading started')}>Start trading</Button>}
                {st === 'emergency_stop' && <Button variant="primary" busy={busy === 'resume'} onClick={async () => { if (await confirm('Resume trading', 'Leave emergency stop and resume copying new entries? A full reconciliation runs first.')) await control('resume', '/control/resume', {}, 'Trading resumed'); }}>Resume</Button>}
                {st === 'running' && <Button variant="warn" busy={busy === 'pause'} onClick={() => control('pause', '/control/pause', {}, 'New entries paused — exits still mirrored')}>Pause new entries</Button>}
                <Button variant="danger" busy={busy === 'em'} onClick={emergency}>Emergency stop</Button>
              </div>
            </div>
          </Card>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Account equity" value={fmtUsd(acct?.equity)} sub={data.accountError ? <span className="text-down">{data.accountError}</span> : `${data.mode} · from exchange`} />
            <Stat label="Available" value={fmtUsd(acct?.available)} sub={`margin used ${fmtUsd(acct?.marginUsed)}`} />
            <Stat label="Unrealised P&L" value={fmtUsd(acct?.positions?.reduce((s: number, p: any) => s + p.unrealizedPnl, 0))} tone={pnlTone(acct?.positions?.reduce((s: number, p: any) => s + p.unrealizedPnl, 0))} sub={`copies ${fmtUsd(data.unrealizedCopies)}`} />
            <Stat label="Realised P&L (net)" value={fmtUsd(data.performance.realizedLifetime)} tone={pnlTone(data.performance.realizedLifetime)} sub="lifetime, after fees" />
            <Stat label="Today" value={fmtUsd(data.performance.realizedToday)} tone={pnlTone(data.performance.realizedToday)} sub={zoneSuffix() ? `realised since ${fmtClock(utcMidnight())}${zoneSuffix()} (00:00 UTC)` : 'realised since 00:00 UTC'} />
            <Stat label="This week" value={fmtUsd(data.performance.realizedWeek)} tone={pnlTone(data.performance.realizedWeek)} />
            <Stat label="Followed traders" value={data.followedTraders} sub={<Link className="text-accent" href="/traders/">manage →</Link>} />
            <Stat label="Open positions" value={data.openPositions} sub={data.performance.winRate !== null ? `win rate ${data.performance.winRate.toFixed(0)}% of ${data.performance.closedPositions}` : 'no closed copies yet'} />
          </div>

          <EquityChart />

          <div className="grid gap-4 lg:grid-cols-3">
            <Card title="Recent copy activity" className="lg:col-span-2" action={<Link href="/history/" className="text-xs text-accent">all →</Link>}>
              {data.recentExecutions.length === 0 ? <Empty>No executions yet. Follow a trader and start trading.</Empty> : (
                <ul className="divide-y divide-line">
                  {data.recentExecutions.map((e: any) => (
                    <li key={e.id} className="flex items-center justify-between gap-2 py-2 text-sm">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2"><Side direction={e.direction} /><b>{e.coin}</b><span className="text-muted">{e.action}</span><Status s={e.outcome} /></div>
                        <div className="truncate text-xs text-muted">{e.username ?? e.invo_user_id} · {ago(e.started_at)}{e.notes ? ` · ${e.notes}` : ''}</div>
                      </div>
                      <div className="num text-right text-xs">
                        <div>{fmtNum(e.executed_size)} @ {fmtNum(e.avg_price, 6)}</div>
                        {e.slippage_bps !== null && <div className="text-muted">slip {fmtNum(e.slippage_bps, 1)} bp</div>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="System health">
              <div className="flex items-center justify-between py-1.5 text-sm"><span className="text-muted">Worker</span><Badge color={data.health.worker.alive ? 'green' : 'red'}>{data.health.worker.alive ? `alive · ${ago(data.health.worker.lastHeartbeat)}` : 'NOT RUNNING'}</Badge></div>
              <SyncRow label="Invo feed" s={data.health.feed} />
              <SyncRow label="Invo API" s={data.health.invo} />
              <SyncRow label="Hyperliquid" s={data.health.hyperliquid} />
              <div className="flex items-center justify-between py-1.5 text-sm"><span className="text-muted">Reconciliation</span>
                {data.health.reconcile ? <Badge color={data.health.reconcile.ok ? 'green' : 'red'}>{data.health.reconcile.ok ? `ok · ${ago(data.health.reconcile.at)}` : 'MISMATCH'}</Badge> : <Badge>—</Badge>}</div>
              {data.health.reconcile && !data.health.reconcile.ok && <p className="mt-2 text-xs text-down">{data.health.reconcile.error ?? 'Positions differ from the exchange. Open Positions to resolve.'}</p>}
              <Link href="/settings/?tab=system" className="mt-2 block text-xs text-accent">events & logs →</Link>
            </Card>
          </div>
        </>
      )}
    </Shell>
  );
}
