'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Shell } from '@/components/shell';
import { Badge, Button, Card, Empty, ErrorBox, Status, Tabs, pnlTone, useAction, useToast } from '@/components/ui';
import { UnfollowDialog } from '@/components/trader-actions';
import { TraderSearch } from '@/components/trader-search';
import { ImportFromInvo } from '@/components/import-invo';
import { Avatar } from '@/components/avatar';
import { useApi } from '@/lib/hooks';
import { ago, api, fmtNum, fmtPct, fmtUsd } from '@/lib/api';

type Filter = 'followed' | 'qualified' | 'discovered' | 'pending' | 'blacklisted' | 'unfollowed';

function wl(s: any) { if (!s || s.wonPositions == null) return null; return s.lostPositions > 0 ? s.wonPositions / s.lostPositions : s.wonPositions; }

export default function Traders() {
  const [filter, setFilter] = useState<Filter>('followed');
  const { data, error, reload } = useApi<any[]>(`/traders?filter=${filter}`, { refreshMs: 30000 });
  const runs = useApi<any[]>('/discovery/runs');
  const settings = useApi<any>('/settings');
  const { toast, toastEl } = useToast();
  const { busy, run } = useAction(toast);
  const [dlg, setDlg] = useState<{ t: any; mode: 'unfollow' | 'blacklist' } | null>(null);

  const follow = async (invoUserId: string): Promise<boolean> => {
    const r: any = await run(`f:${invoUserId}`, () => api('/traders/follow', { method: 'POST', body: { invoUserId } }));
    if (!r) return false;
    if (r.status !== 'done') { toast('Follow is still processing…'); return false; }
    const name = r.result?.username ? `@${r.result.username}` : 'this trader';
    const st = r.result?.invoFollowStatus;
    if (r.result?.alreadyFollowing) toast(`You already follow ${name}`);
    else toast(st === 'ok' ? `Now following ${name} (also on Invo)` : `Following ${name} in the app; Invo follow ${st}: ${r.result?.invoError ?? ''}`, st === 'ok' ? 'ok' : 'err');
    void reload();
    return true;
  };
  const d = settings.data?.discovery;
  const lastRun = runs.data?.[0];

  return (
    <Shell title="Traders">
      {toastEl}
      {dlg && <UnfollowDialog trader={dlg.t} mode={dlg.mode} toast={toast} onDone={reload} onClose={() => setDlg(null)} />}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Find & follow a trader" action={<ImportFromInvo onChanged={() => void reload()} toast={toast} />}>
          <TraderSearch onFollow={follow} busyKey={busy} />
        </Card>
        <Card title="Automatic discovery" action={<Button busy={busy === 'disc'} onClick={async () => { const r: any = await run('disc', () => api('/discovery/run', { method: 'POST' })); if (r) { toast(r.status === 'done' ? `Scanned ${r.result.scanned}, qualified ${r.result.qualified}, auto-followed ${r.result.autoFollowed}` : 'Discovery still running…'); void reload(); void runs.reload(); setFilter('qualified'); } }}>Run discovery now</Button>}>
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge color={d?.autoDiscover ? 'green' : 'gray'}>auto-discover {d?.autoDiscover ? `every ${d.intervalMinutes}m` : 'off'}</Badge>
            <Badge color={d?.autoFollow ? 'amber' : 'gray'}>auto-follow {d?.autoFollow ? `on (max ${d.maxFollowed})` : 'off'}</Badge>
            <Link href="/settings/?tab=discovery" className="text-accent">criteria →</Link>
          </div>
          <p className="mt-2 text-xs text-muted">{lastRun ? `Last run ${ago(lastRun.started_at)} (${lastRun.trigger}): ${lastRun.error ? `error: ${lastRun.error}` : `${lastRun.scanned ?? '…'} scanned, ${lastRun.qualified ?? '…'} qualified, ${lastRun.auto_followed ?? 0} auto-followed`}` : 'Never run.'}</p>
          <p className="mt-1 text-[11px] text-muted">Historical performance does not guarantee future results.</p>
        </Card>
      </div>

      <Tabs value={filter} onChange={setFilter} items={[
        { value: 'followed', label: 'Following' }, { value: 'qualified', label: 'Qualified candidates' }, { value: 'discovered', label: 'All discovered' },
        { value: 'pending', label: 'Pending evaluation' }, { value: 'blacklisted', label: 'Blacklisted' }, { value: 'unfollowed', label: 'Unfollowed' },
      ]} />
      <ErrorBox error={error} />
      {data && data.length === 0 && <Empty>{filter === 'followed' ? 'You are not following anyone yet. Search for a trader by username above, or run discovery.' : 'Nothing here.'}</Empty>}
      <div className="grid gap-3 md:grid-cols-2">
        {data?.map(t => {
          const s = t.stats ?? {};
          const followed = t.follow_status === 'active';
          return (
            <div key={t.id} className="rounded-xl border border-line bg-panel p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-3">
                  <Link href={`/trader/?id=${t.id}`} className="shrink-0"><Avatar traderId={t.id} name={t.username} v={t.avatar_v} color={t.avatar_color} size={40} /></Link>
                  <div className="min-w-0">
                    <Link href={`/trader/?id=${t.id}`} className="font-semibold hover:text-accent">{t.username ?? 'unknown'}</Link>
                    <div className="truncate text-[11px] text-muted">{t.invo_user_id}</div>
                  </div>
                </div>
                <div className="flex flex-wrap justify-end gap-1">
                  {followed && <Badge color={t.follow_source === 'auto' ? 'amber' : t.follow_source === 'invo' ? 'green' : 'blue'}>{t.follow_source === 'auto' ? 'auto-followed' : t.follow_source === 'invo' ? 'from Invo' : 'manual'}</Badge>}
                  {followed && !t.copy_enabled && <Badge color="gray">copy off</Badge>}
                  {t.blacklist_reason !== null && t.blacklist_reason !== undefined && <Badge color="red">blacklisted</Badge>}
                  {t.evaluation_status === 'pending_evaluation' && <Badge color="gray">pending</Badge>}
                  {t.qualified === true && !followed && <Badge color="green">qualified</Badge>}
                  {followed && t.invo_follow_status !== 'ok' && <Badge color="red">Invo follow {t.invo_follow_status}</Badge>}
                </div>
              </div>
              <div className="num mt-3 grid grid-cols-3 gap-2 text-xs sm:grid-cols-6">
                <div><div className="text-muted">Win rate</div>{fmtPct(s.winRate)}</div>
                <div><div className="text-muted">Return</div>{fmtPct(s.percentChange, 0)}</div>
                <div><div className="text-muted">W/L</div>{fmtNum(wl(s), 2)}</div>
                <div><div className="text-muted">Closed</div>{fmtNum(s.closedPositions, 0)}</div>
                <div><div className="text-muted">Score</div>{fmtNum(t.score, 1)}</div>
                <div><div className="text-muted">Copy P&L</div><span className={pnlTone(t.copy_pnl) === 'up' ? 'text-up' : pnlTone(t.copy_pnl) === 'down' ? 'text-down' : ''}>{fmtUsd(t.copy_pnl)}</span>{t.copy_closed > 0 && <div className="text-muted" title="Closed copies that made money after fees">{t.copy_wins}/{t.copy_closed} won</div>}</div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {t.open_copies > 0 && <Badge color="blue">{t.open_copies} open</Badge>}
                {t.unfollow_policy && !followed && <Status s={t.unfollow_policy} />}
                <div className="ml-auto flex gap-2">
                  {!followed && <Button busy={busy === `f:${t.invo_user_id}`} onClick={() => follow(t.invo_user_id)}>Follow</Button>}
                  {followed && <Button variant="ghost" onClick={() => setDlg({ t, mode: 'unfollow' })}>Unfollow</Button>}
                  {t.blacklist_reason == null && <Button variant="ghost" onClick={() => setDlg({ t, mode: 'blacklist' })}>Blacklist</Button>}
                  {t.blacklist_reason != null && <Button variant="ghost" onClick={() => run('ub', () => api(`/traders/${t.id}/blacklist`, { method: 'DELETE' }), 'Removed from blacklist').then(reload)}>Un-blacklist</Button>}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </Shell>
  );
}
