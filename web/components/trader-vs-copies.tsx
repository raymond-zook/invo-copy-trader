'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Card, Side } from '@/components/ui';
import { ago } from '@/lib/api';

export type ComparedTrade = {
  positionId: string; coin: string; direction: string; leverage: number | null; openedAt: string; closedAt: string | null; closeReason: string | null;
  traderMovePct: number | null; copyMovePct: number | null; gapPct: number | null; feesPct: number | null; net: number; returnPct: number | null; comparable: boolean;
};
export type Comparison = {
  mode: string; compared: number; notCompared: number; traderWins: number; copyWins: number; winsLost: number;
  avgTraderMovePct: number | null; typicalMovePct: number | null; avgFeesPct: number | null; avgGapPct: number | null; avgCostPct: number | null;
  net: number; fees: number; verdict: string; trades: ComparedTrade[];
};

const sign = (v: number) => (v > 0 ? '+' : v < 0 ? '−' : '');
const sp = (v: number | null | undefined, d = 2) => (v === null || v === undefined ? '—' : `${sign(Number(v.toFixed(d)))}${Math.abs(v).toFixed(d)}%`);
const su = (v: number) => `${sign(Number(v.toFixed(2)))}$${Math.abs(v).toFixed(2)}`;
const tone = (v: number | null | undefined) => (v === null || v === undefined || Math.abs(v) < 0.005 ? '' : v > 0 ? 'text-up' : 'text-down');
const share = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');

function Fact({ label, value, sub, title }: { label: string; value: string; sub?: string; title?: string }) {
  return (
    <div className="rounded-lg bg-panel-2 px-3 py-2" title={title}>
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-0.5 text-base font-semibold">{value}</div>
      {sub && <div className="text-xs text-muted">{sub}</div>}
    </div>
  );
}

/** The trader's own result on each trade you copied, next to your copy's result after costs. */
export function TraderVsCopies({ c }: { c: Comparison }) {
  const [all, setAll] = useState(false);
  const rows = all ? c.trades : c.trades.slice(0, 15);
  const gap = c.avgGapPct;
  return (
    <Card title={`Trader vs your copies${c.mode === 'paper' ? ' (paper)' : ''}`}>
      <p className="mb-3 text-sm">{c.verdict}</p>
      {c.compared > 0 && (
        <div className="mb-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Fact label="Trader's trades in profit" value={`${c.traderWins} of ${c.compared}`} sub={`${share(c.traderWins, c.compared)} (their price move, before their fees)`} />
          <Fact label="Your copies in profit" value={`${c.copyWins} of ${c.compared}`} sub={`${share(c.copyWins, c.compared)} · net ${su(c.net)} after fees`} />
          <Fact label="Trader's typical move" value={c.typicalMovePct === null ? '—' : `${c.typicalMovePct.toFixed(2)}%`}
            sub={`median size, either way · average ${sp(c.avgTraderMovePct)}`} title="How far the price moved between the trader's entry and close, as a % of the price" />
          <Fact label="What a copy costs" value={c.avgCostPct === null ? '—' : `≈ ${c.avgCostPct.toFixed(2)}%`}
            sub={c.avgFeesPct === null || gap === null ? undefined : `fees ${c.avgFeesPct.toFixed(2)}% ${gap >= 0 ? '+ worse prices' : '− better prices'} ${Math.abs(gap).toFixed(2)}%`}
            title="Per trade, as a % of the position's value: exchange fees, plus how much worse (or better) your entry and exit prices were than the trader's" />
        </div>
      )}
      {c.trades.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-xs">
            <thead className="text-muted">
              <tr className="text-left">
                <th className="py-1.5 pr-3 font-normal">Closed</th>
                <th className="py-1.5 pr-3 font-normal">Trade</th>
                <th className="py-1.5 pr-3 text-right font-normal" title="The trader's price move from their entry to their close, in the trade's direction">Trader's move</th>
                <th className="py-1.5 pr-3 text-right font-normal" title="Your price move from your average entry to your average exit">Your move</th>
                <th className="py-1.5 pr-3 text-right font-normal" title="Fees as a % of the position's value">Fees</th>
                <th className="py-1.5 pr-3 text-right font-normal">Your net</th>
                <th className="py-1.5 text-right font-normal" title="Your net result on the margin you put up">Return</th>
              </tr>
            </thead>
            <tbody className="num">
              {rows.map(t => (
                <tr key={t.positionId} className="border-t border-line">
                  <td className="py-1.5 pr-3 text-muted">{ago(t.closedAt)}</td>
                  <td className="py-1.5 pr-3">
                    <Link href={`/position/?id=${t.positionId}`} className="inline-flex items-center gap-1.5 hover:text-accent">
                      <Side direction={t.direction} /><b className="font-sans">{t.coin}</b>{t.leverage ? <span className="text-muted">{Number(t.leverage.toFixed(1))}x</span> : null}
                    </Link>
                    {!t.comparable && <span className="ml-1.5 font-sans text-muted">not compared</span>}
                  </td>
                  <td className={`py-1.5 pr-3 text-right ${tone(t.traderMovePct)}`}>{sp(t.traderMovePct)}</td>
                  <td className={`py-1.5 pr-3 text-right ${tone(t.copyMovePct)}`}>{sp(t.copyMovePct)}</td>
                  <td className="py-1.5 pr-3 text-right text-muted">{t.feesPct === null ? '—' : `${t.feesPct.toFixed(2)}%`}</td>
                  <td className={`py-1.5 pr-3 text-right ${tone(t.net)}`}>{su(t.net)}</td>
                  <td className={`py-1.5 text-right ${tone(t.returnPct)}`}>{sp(t.returnPct, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {c.trades.length > 15 && (
        <button className="mt-2 text-xs text-accent" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${c.trades.length}`}</button>
      )}
      {c.notCompared > 0 && (
        <p className="mt-2 text-xs text-muted">
          {c.notCompared} closed {c.notCompared === 1 ? 'copy is' : 'copies are'} not compared: the copy closed while the trader&apos;s trade was still open
          (for example closed by you), or prices are missing.
        </p>
      )}
    </Card>
  );
}
