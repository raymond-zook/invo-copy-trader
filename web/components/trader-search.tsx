'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Field, inputCls } from '@/components/ui';
import { api } from '@/lib/api';

type Hit = {
  invoUserId: string; username: string; name: string | null; verified: boolean; isPrivate: boolean;
  avatarColor: string | null; traderId: string | null; following: boolean; blacklisted: boolean;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Search Invo users by username/name (Invo's own search) and follow from the results. */
export function TraderSearch({ onFollow, busyKey }: { onFollow: (idOrUsername: string) => Promise<boolean>; busyKey: string | null }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const search = async (text: string) => {
    const term = text.trim().replace(/^@/, '');
    if (term.length < 2 || UUID.test(term)) { setHits(null); setErr(null); return; }
    const my = ++seq.current;
    setLoading(true); setErr(null);
    try {
      const r: any = await api(`/traders/search?q=${encodeURIComponent(term)}`);
      if (my !== seq.current) return;
      if (r.status !== 'done') { setErr('Search is taking longer than usual — is the worker running?'); setHits(null); }
      else setHits(r.result as Hit[]);
    } catch (e) { if (my === seq.current) { setErr((e as Error).message); setHits(null); } }
    finally { if (my === seq.current) setLoading(false); }
  };

  // search as you type (debounced)
  useEffect(() => { const h = setTimeout(() => void search(q), 450); return () => clearTimeout(h); }, [q]);

  const follow = async (h: Hit) => {
    if (await onFollow(h.invoUserId)) setHits(prev => prev?.map(x => x.invoUserId === h.invoUserId ? { ...x, following: true } : x) ?? null);
  };
  const term = q.trim().replace(/^@/, '');
  const isId = UUID.test(term);

  return (
    <div>
      <form onSubmit={e => { e.preventDefault(); if (isId) void onFollow(term).then(ok => ok && setQ('')); else void search(q); }}>
        <Field label="Invo username or user ID" hint="Search works like Invo's search box: type part of a username or display name.">
          <div className="flex gap-2">
            <input className={inputCls} value={q} onChange={e => setQ(e.target.value)} placeholder="e.g. lazylegendx" autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="search" />
            <Button type="submit" variant="primary" busy={loading || (isId && busyKey === `f:${term}`)}>{isId ? 'Follow' : 'Search'}</Button>
          </div>
        </Field>
      </form>
      {err && <p className="mt-2 text-sm text-down">{err}</p>}
      {hits && hits.length === 0 && !loading && <p className="mt-3 text-sm text-muted">No Invo users match “{term}”.</p>}
      {hits && hits.length > 0 && (
        <ul className="mt-3 max-h-80 divide-y divide-line overflow-y-auto rounded-lg border border-line">
          {hits.map(h => (
            <li key={h.invoUserId} className="flex items-center gap-3 px-3 py-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-black/80" style={{ background: h.avatarColor ?? '#64748b' }}>
                {(h.name || h.username).slice(0, 1).toUpperCase()}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 truncate text-sm font-medium">
                  <span className="truncate">{h.name || h.username}</span>
                  {h.verified && <span title="Verified on Invo" className="text-accent">✓</span>}
                </div>
                <div className="truncate text-xs text-muted">@{h.username}</div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {h.isPrivate && <Badge>private</Badge>}
                {h.blacklisted && <Badge color="red">blacklisted</Badge>}
                {h.following
                  ? <>{h.traderId ? <Link href={`/trader/?id=${h.traderId}`} className="text-xs text-accent">view</Link> : null}<Badge color="green">following</Badge></>
                  : <Button variant="primary" busy={busyKey === `f:${h.invoUserId}`} onClick={() => follow(h)}>Follow</Button>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
