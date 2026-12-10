'use client';
import { useEffect, useState } from 'react';
import { ago, api, fmtPct } from '@/lib/api';
import { Button, Card, ErrorBox } from '@/components/ui';

interface Pf {
  id: string; title: string; type: string | null; openTrades: string[]; openCount: number; closedPositions: number | null; winRate: number | null;
  following: boolean; followedAt: string | null; invoFollowStatus: string | null; invoFollowError: string | null; lastWatchedAt: string | null;
  source: string | null;
}

/**
 * A followed trader's Invo portfolios. Following a portfolio makes the bot read its trades directly
 * from Invo, so trades the trader never posts are copied too.
 */
export function PortfolioChoice({ trader, onSaved, toast }: { trader: any; onSaved: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const [data, setData] = useState<{ copyOtherPortfolios: boolean; portfolios: Pf[]; missing: { id: string; title: string | null }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const r: any = await api(`/traders/${trader.id}/portfolios`);
      if (r.status !== 'done') { setError('Invo is slow to answer; try again in a moment.'); return; }
      setData(r.result);
    } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void load(); }, [trader.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (key: string, fn: () => Promise<any>, done: (r: any) => string) => {
    setBusy(key);
    try {
      const r: any = await fn();
      if (r?.status && r.status !== 'done') toast('The worker is busy; the change is queued and will go through shortly.');
      else toast(done(r?.result ?? r));
      await load(); onSaved();
    } catch (e) { toast((e as Error).message, 'err'); } finally { setBusy(null); }
  };
  const follow = (p: { id: string; title: string | null }) => act(p.id, () => api(`/traders/${trader.id}/portfolios/${p.id}/follow`, { method: 'POST', body: {} }),
    r => `Following "${r.title ?? p.title}". ${r.invoFollowStatus === 'failed' ? `(Following it on Invo failed: ${r.invoError})` : 'Also followed on Invo.'}`);
  const unfollow = (p: { id: string; title: string | null }) => act(p.id, () => api(`/traders/${trader.id}/portfolios/${p.id}/unfollow`, { method: 'POST', body: {} }),
    r => `Stopped following "${r.title ?? p.title}".${r.openCopies ? ` ${r.openCopies} open cop${r.openCopies === 1 ? 'y keeps' : 'ies keep'} following its exits.` : ''}`);
  const setOthers = (on: boolean) => act('others', () => api(`/traders/${trader.id}/settings`, { method: 'PATCH', body: { copyOtherPortfolios: on } }),
    () => (on ? 'Posted trades from all portfolios are copied' : 'Only the portfolios you follow are copied'));

  const followedCount = data ? data.portfolios.filter(p => p.following).length + data.missing.length : 0;
  return (
    <Card title="Portfolios">
      <ErrorBox error={error} />
      {!data && !error && <p className="text-sm text-muted">Loading portfolios from Invo…</p>}
      {data && (
        <>
          <ul className="divide-y divide-line">
            {data.portfolios.map(p => (
              <li key={p.id} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="font-medium">{p.title || 'Untitled portfolio'}{p.type === 'live' && <span className="ml-2 rounded border border-line px-1 text-xs font-normal text-muted">Live</span>}</div>
                  <div className="text-xs text-muted">
                    {/* Invo's portfolio list leaves a live portfolio's closed count and win rate at zero */}
                    {p.type === 'live'
                      ? 'The trader\'s real exchange account, read from Invo\'s live positions'
                      : <>
                          {p.openCount ? `Open now: ${p.openTrades.join(', ')}${p.openCount > p.openTrades.length ? ` +${p.openCount - p.openTrades.length} more` : ''}` : 'Nothing open'}
                          {p.closedPositions != null ? ` · ${p.closedPositions} closed` : ''}
                          {p.winRate != null ? ` · win rate ${fmtPct(Number(p.winRate))}` : ''}
                        </>}
                  </div>
                  {p.following && (
                    <div className="text-xs text-muted">
                      Followed {ago(p.followedAt)}{p.lastWatchedAt ? ` · last read ${ago(p.lastWatchedAt)}` : ' · first read pending'}
                      {p.source === 'invo' ? ' · imported: you watch it on Invo' : p.invoFollowStatus === 'failed' ? ` · following on Invo failed: ${p.invoFollowError ?? 'unknown error'}` : p.invoFollowStatus === 'ok' ? ' · also followed on Invo' : ''}
                    </div>
                  )}
                </div>
                {p.following
                  ? <Button busy={busy === p.id} disabled={busy !== null} onClick={() => unfollow(p)}>Following ✓ · Unfollow</Button>
                  : <Button variant="primary" busy={busy === p.id} disabled={busy !== null || trader.follow_status !== 'active'} onClick={() => follow(p)}>Follow</Button>}
              </li>
            ))}
            {data.missing.map(m => (
              <li key={m.id} className="flex items-start justify-between gap-3 py-2">
                <div className="text-sm text-muted">&ldquo;{m.title ?? m.id.slice(0, 8)}&rdquo; is followed but Invo no longer lists it (deleted?).</div>
                <Button busy={busy === m.id} disabled={busy !== null} onClick={() => unfollow(m)}>Unfollow</Button>
              </li>
            ))}
            {!data.portfolios.length && !data.missing.length && <li className="py-2 text-sm text-muted">Invo lists no portfolios for this trader.</li>}
          </ul>
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={data.copyOtherPortfolios} disabled={busy !== null} onChange={e => setOthers(e.target.checked)} />
            <span>
              Also copy trades this trader <em>posts</em> from portfolios you don&rsquo;t follow
              {!data.copyOtherPortfolios && followedCount === 0 && <span className="block text-xs text-warn">You follow none of their portfolios, so nothing from this trader is copied.</span>}
            </span>
          </label>
          <p className="mt-3 text-xs text-muted">
            Following a portfolio makes the bot read its trades directly from Invo, so its new trades are copied even when the trader
            never posts them. Trades already open when you follow are not copied, and open copies always follow their exits.
            Following here also follows the portfolio on Invo.
          </p>
        </>
      )}
    </Card>
  );
}
