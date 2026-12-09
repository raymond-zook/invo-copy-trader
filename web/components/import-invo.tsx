'use client';
import { useState } from 'react';
import { Badge, Button, Modal } from '@/components/ui';
import { api } from '@/lib/api';

type Row = {
  invoUserId: string; username: string; name: string | null; verified: boolean; avatarColor: string | null;
  traderId: string | null; following: boolean; blacklisted: boolean; unfollowedBefore: boolean;
};
type Result = { kind: 'followed' | 'already' | 'failed' | 'pending'; msg?: string };

/**
 * "Import from Invo": lists everyone your Invo account follows, shows which are already followed in
 * this app, and follows the selected ones one by one (a failure never stops the rest).
 */
export function ImportFromInvo({ onChanged, toast }: { onChanged: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<{ username: string } | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, Result>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const selectable = (r: Row) => !r.following && !r.blacklisted && results[r.invoUserId]?.kind !== 'followed' && results[r.invoUserId]?.kind !== 'already';

  const load = async () => {
    setLoading(true); setError(null); setResults({});
    try {
      const r: any = await api('/traders/invo-following');
      if (r.status !== 'done') throw new Error('Invo is taking too long to answer. Try again in a moment.');
      setAccount(r.result.account); setRows(r.result.traders);
      setSel(new Set((r.result.traders as Row[]).filter(x => !x.following && !x.blacklisted).map(x => x.invoUserId)));
    } catch (e) { setError((e as Error).message); setRows([]); }
    finally { setLoading(false); }
  };
  const openDialog = () => { setOpen(true); void load(); };

  const toggle = (id: string) => setSel(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const newRows = rows.filter(selectable);
  const allSelected = newRows.length > 0 && newRows.every(r => sel.has(r.invoUserId));

  const followSelected = async () => {
    const todo = rows.filter(r => sel.has(r.invoUserId) && selectable(r));
    if (!todo.length) return;
    let followed = 0, already = 0, failed = 0;
    setProgress({ done: 0, total: todo.length });
    for (const [i, r] of todo.entries()) {
      setResults(x => ({ ...x, [r.invoUserId]: { kind: 'pending' } }));
      let res: Result;
      try {
        const out: any = await api('/traders/follow', { method: 'POST', body: { invoUserId: r.invoUserId } });
        if (out.status !== 'done') { res = { kind: 'failed', msg: 'still processing, check the Following tab shortly' }; failed++; }
        else if (out.result?.alreadyFollowing) { res = { kind: 'already' }; already++; }
        else if (out.result?.invoFollowStatus === 'failed') { res = { kind: 'followed', msg: `followed in app; Invo follow failed: ${out.result.invoError ?? ''}` }; followed++; }
        else { res = { kind: 'followed' }; followed++; }
      } catch (e) {
        const m = (e as Error).message;
        res = /already/i.test(m) ? { kind: 'already' } : { kind: 'failed', msg: m };
        if (res.kind === 'already') already++; else failed++;
      }
      setResults(x => ({ ...x, [r.invoUserId]: res }));
      setProgress({ done: i + 1, total: todo.length });
    }
    setSel(new Set());
    setProgress(null);
    const parts = [followed && `followed ${followed}`, already && `${already} already followed`, failed && `${failed} failed`].filter(Boolean).join(', ');
    toast(parts ? parts[0].toUpperCase() + parts.slice(1) : 'Nothing to do', failed ? 'err' : 'ok');
    onChanged();
  };

  const busy = progress !== null;
  const inApp = rows.filter(r => r.following || ['followed', 'already'].includes(results[r.invoUserId]?.kind ?? '')).length;

  return (
    <>
      <Button onClick={openDialog}>Import from Invo</Button>
      <Modal open={open} title="Import traders you follow on Invo" onClose={() => { if (!busy) setOpen(false); }}>
        {loading && <p className="py-6 text-center text-sm text-muted">Loading the traders your Invo account follows…</p>}
        {error && (
          <div className="space-y-3">
            <p className="rounded-md border border-down/40 bg-down/10 p-3 text-sm text-down">{error}</p>
            <Button onClick={() => void load()}>Try again</Button>
          </div>
        )}
        {!loading && !error && account && (
          <>
            <p className="mb-3 text-sm text-muted">
              <b className="text-text">@{account.username}</b> follows {rows.length} trader{rows.length === 1 ? '' : 's'} on Invo. {inApp} already followed here.
              Traders you follow here have their new trades copied (in your current trading mode) and sent to Telegram.
            </p>
            {rows.length === 0 ? <p className="py-4 text-sm text-muted">Your Invo account doesn’t follow anyone yet.</p> : (
              <>
                <label className="mb-2 flex items-center gap-2 text-sm">
                  <input type="checkbox" disabled={busy || newRows.length === 0} checked={allSelected}
                    onChange={() => setSel(allSelected ? new Set() : new Set(newRows.map(r => r.invoUserId)))} />
                  Select all not yet followed ({newRows.length})
                </label>
                <ul className="max-h-[50vh] divide-y divide-line overflow-y-auto rounded-lg border border-line">
                  {rows.map(r => {
                    const res = results[r.invoUserId];
                    const can = selectable(r);
                    return (
                      <li key={r.invoUserId}>
                        <label className={`flex items-center gap-3 px-3 py-2.5 ${can && !busy ? 'cursor-pointer' : 'opacity-90'}`}>
                          <input type="checkbox" disabled={!can || busy} checked={can && sel.has(r.invoUserId)} onChange={() => toggle(r.invoUserId)} />
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-black/80" style={{ background: r.avatarColor ?? '#64748b' }}>
                            {(r.name || r.username).slice(0, 1).toUpperCase()}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm">{r.name || r.username}{r.verified && <span className="ml-1 text-accent">✓</span>}</span>
                            <span className="block truncate text-xs text-muted">@{r.username}{res?.msg ? ` · ${res.msg}` : ''}</span>
                          </span>
                          <span className="shrink-0">
                            {res?.kind === 'pending' ? <Badge color="blue">following…</Badge>
                              : res?.kind === 'followed' ? (res.msg ? <Badge color="amber">followed, Invo failed</Badge> : <Badge color="green">✓ followed</Badge>)
                              : res?.kind === 'already' ? <Badge color="green">already following</Badge>
                              : res?.kind === 'failed' ? <Badge color="red">failed</Badge>
                              : r.following ? <Badge color="green">already following</Badge>
                              : r.blacklisted ? <Badge color="red">blacklisted</Badge>
                              : r.unfollowedBefore ? <Badge color="amber">unfollowed before</Badge>
                              : null}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
                {rows.some(r => r.blacklisted) && <p className="mt-2 text-[11px] text-muted">Blacklisted traders can’t be imported. Remove them from the blacklist first (Blacklisted tab).</p>}
              </>
            )}
            <div className="mt-4 flex items-center justify-between gap-2">
              <span className="text-xs text-muted">{progress ? `Following ${progress.done} of ${progress.total}…` : `${[...sel].filter(id => rows.some(r => r.invoUserId === id && selectable(r))).length} selected`}</span>
              <div className="flex gap-2">
                <Button disabled={busy} onClick={() => setOpen(false)}>Close</Button>
                <Button variant="primary" busy={busy} disabled={![...sel].some(id => rows.some(r => r.invoUserId === id && selectable(r)))} onClick={() => void followSelected()}>
                  Follow selected
                </Button>
              </div>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
