'use client';
import { useEffect, useState } from 'react';
import { api, fmtPct } from '@/lib/api';
import { Button, Card, ErrorBox } from '@/components/ui';

interface Pf { id: string; title: string; type: string | null; openTrades: string[]; closedPositions: number | null; winRate: number | null }

/**
 * Which of a trader's Invo portfolios are copied. "All" stores null. Positions already copied are
 * always managed to the close; only new opens are filtered.
 */
export function PortfolioChoice({ trader, onSaved, toast }: { trader: any; onSaved: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const saved: string[] | null = trader.copy_portfolio_ids ?? null;
  const [list, setList] = useState<Pf[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(saved === null);
  const [picked, setPicked] = useState<string[]>(saved ?? []);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const r: any = await api(`/traders/${trader.id}/portfolios`);
      if (r.status !== 'done') { setError('Invo is slow to answer; try again in a moment.'); return; }
      setList(r.result.portfolios);
    } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void load(); }, [trader.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setAll(saved === null); setPicked(saved ?? []); }, [JSON.stringify(saved)]); // eslint-disable-line react-hooks/exhaustive-deps

  const changed = all ? saved !== null : saved === null || [...picked].sort().join() !== [...saved].sort().join();
  const save = async () => {
    if (!all && !picked.length) { toast('Tick at least one portfolio, or choose "All portfolios".', 'err'); return; }
    setSaving(true);
    try {
      await api(`/traders/${trader.id}/settings`, { method: 'PATCH', body: { copyPortfolioIds: all ? null : picked } });
      toast(all ? 'Copying every portfolio' : `Copying ${picked.length} portfolio${picked.length > 1 ? 's' : ''}`);
      onSaved();
    } catch (e) { toast((e as Error).message, 'err'); } finally { setSaving(false); }
  };
  const toggle = (id: string) => setPicked(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id]));
  const gone = picked.filter(id => list && !list.some(p => p.id === id));

  return (
    <Card title="Portfolios to copy" action={<Button variant="primary" busy={saving} disabled={!changed} onClick={save}>Save</Button>}>
      <div className="mb-3 flex flex-wrap gap-4 text-sm">
        <label className="flex items-center gap-2"><input type="radio" checked={all} onChange={() => setAll(true)} /> All portfolios</label>
        <label className="flex items-center gap-2"><input type="radio" checked={!all} onChange={() => setAll(false)} /> Only the ones I tick</label>
      </div>
      <ErrorBox error={error} />
      {!list && !error && <p className="text-sm text-muted">Loading portfolios from Invo…</p>}
      {list && (
        <ul className="divide-y divide-line">
          {list.map(p => (
            <li key={p.id} className={`flex items-start gap-3 py-2 ${all ? 'opacity-60' : ''}`}>
              <input type="checkbox" className="mt-1" disabled={all} checked={all || picked.includes(p.id)} onChange={() => toggle(p.id)} />
              <div className="min-w-0">
                <div className="font-medium">{p.title || 'Untitled portfolio'}</div>
                <div className="text-xs text-muted">
                  {p.openTrades.length ? `Open now: ${p.openTrades.join(', ')}` : 'Nothing open'}
                  {p.closedPositions != null ? ` · ${p.closedPositions} closed` : ''}
                  {p.winRate != null ? ` · win rate ${fmtPct(Number(p.winRate))}` : ''}
                </div>
              </div>
            </li>
          ))}
          {!list.length && <li className="py-2 text-sm text-muted">Invo lists no portfolios for this trader.</li>}
          {!all && gone.map(id => (
            <li key={id} className="flex items-start gap-3 py-2">
              <input type="checkbox" className="mt-1" checked onChange={() => toggle(id)} />
              <div className="text-sm text-muted">A portfolio no longer on Invo ({id.slice(0, 8)}…)</div>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-muted">
        Only new trades are filtered: copies already open are always followed to the close. Trades from deleted portfolios
        are checked with Invo and skipped unless their portfolio is ticked. If a trade in a copied portfolio is never posted
        to the feed, you get a &ldquo;trade not posted&rdquo; alert instead of a copy.
      </p>
    </Card>
  );
}
