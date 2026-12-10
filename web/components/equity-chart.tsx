'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Card, ErrorBox, cx } from '@/components/ui';
import { useApi } from '@/lib/hooks';

type Range = '1d' | '7d' | '30d' | 'all';
type Point = { t: number; v: number };
type EquityData = { mode: string; range: Range; from: string; bucketSec: number; points: Point[] };

const RANGES: { value: Range; label: string; title: string }[] = [
  { value: '1d', label: '1D', title: 'Last 24 hours' }, { value: '7d', label: '1W', title: 'Last 7 days' },
  { value: '30d', label: '1M', title: 'Last 30 days' }, { value: 'all', label: 'All', title: 'Since the first record' },
];
const PLOT_H = 200;     // plot height (px)
const AXIS_H = 24;      // x-axis label band below the plot
const PAD_TOP = 8;
const PAD_RIGHT = 12;   // room for the end dot

function niceStep(span: number, count: number) {
  const raw = span / Math.max(1, count);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const r = raw / mag;
  return (r <= 1 ? 1 : r <= 2 ? 2 : r <= 2.5 ? 2.5 : r <= 5 ? 5 : 10) * mag;
}

function usd(v: number, decimals: number) {
  return `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const TIME_STEPS = [5 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 91 * DAY];
const fmtClock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const fmtDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const fmtFull = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function timeTicks(t0: number, t1: number, maxTicks: number): { t: number; label: string }[] {
  const span = t1 - t0;
  const step = TIME_STEPS.find(s => span / s <= maxTicks) ?? TIME_STEPS[TIME_STEPS.length - 1];
  const midnight = new Date(t0); midnight.setHours(0, 0, 0, 0);
  let t = midnight.getTime();
  if (step < DAY) { while (t < t0) t += step; } else { while (t < t0) { const d = new Date(t); d.setDate(d.getDate() + 1); t = d.getTime(); } }
  const out: { t: number; label: string }[] = [];
  for (let guard = 0; t <= t1 && guard < 50; guard++) {
    const d = new Date(t);
    const atMidnight = d.getHours() === 0 && d.getMinutes() === 0;
    out.push({ t, label: step < DAY && !atMidnight ? fmtClock.format(d) : fmtDay.format(d) });
    if (step < DAY) t += step; else { d.setDate(d.getDate() + Math.round(step / DAY)); t = d.getTime(); }
  }
  return out;
}

/** Account value over time: one line, hover or arrow keys for a readout, values also as a table. */
export function EquityChart() {
  const [range, setRange] = useState<Range>('7d');
  const { data, error } = useApi<EquityData>(`/equity?range=${range}`, { refreshMs: 60_000, events: [] });
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => setHover(null), [range]);

  const pts = useMemo(() => data?.points ?? [], [data]);
  const stale = !!data && data.range !== range;

  const g = useMemo(() => {
    if (pts.length < 2 || width < 120) return null;
    const vs = pts.map(p => p.v);
    let lo = Math.min(...vs), hi = Math.max(...vs);
    if (hi - lo < Math.max(0.01, Math.abs(hi) * 1e-5)) { const pad = Math.max(1, Math.abs(hi) * 0.002); lo -= pad; hi += pad; }
    else { const pad = (hi - lo) * 0.08; lo -= pad; hi += pad; }
    const step = niceStep(hi - lo, 4);
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const decimals = step >= 1 ? 0 : Math.min(2, Math.ceil(-Math.log10(step) - 1e-9));
    const ticks: number[] = [];
    for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toFixed(6)));
    const labels = ticks.map(v => usd(v, decimals));
    const left = Math.ceil(Math.max(...labels.map(l => l.length)) * 6.8) + 10;
    const plotW = Math.max(40, width - left - PAD_RIGHT);
    const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
    const x = (t: number) => left + ((t - t0) / Math.max(1, t1 - t0)) * plotW;
    const y = (v: number) => PAD_TOP + (1 - (v - lo) / (hi - lo)) * (PLOT_H - PAD_TOP);
    // break the line where the recorder was off (gaps much longer than one bucket)
    const gap = Math.max(10 * MIN, 5 * (data?.bucketSec ?? 60) * 1000);
    const segs: Point[][] = [];
    for (const p of pts) {
      const cur = segs[segs.length - 1];
      if (!cur || p.t - cur[cur.length - 1].t > gap) segs.push([p]); else cur.push(p);
    }
    const line = segs.map(s => s.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')).join('');
    const area = segs.filter(s => s.length > 1).map(s =>
      `M${x(s[0].t).toFixed(1)},${PLOT_H}` + s.map(p => `L${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('') + `L${x(s[s.length - 1].t).toFixed(1)},${PLOT_H}Z`).join('');
    const xt = timeTicks(t0, t1, Math.max(2, Math.floor(plotW / 90)));
    return { x, y, ticks, labels, left, plotW, line, area, xt, decimals: Math.max(2, decimals) };
  }, [pts, width, data?.bucketSec]);

  const first = pts[0], last = pts[pts.length - 1];
  const change = first && last ? last.v - first.v : null;
  const changePct = change !== null && first.v ? (change / first.v) * 100 : null;

  const nearest = (px: number) => {
    if (!g) return null;
    const t = pts[0].t + ((px - g.left) / g.plotW) * (pts[pts.length - 1].t - pts[0].t);
    let a = 0, b = pts.length - 1;
    while (b - a > 1) { const m = (a + b) >> 1; if (pts[m].t < t) a = m; else b = m; }
    return Math.abs(pts[a].t - t) <= Math.abs(pts[b].t - t) ? a : b;
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (!pts.length) return;
    const cur = hover ?? pts.length - 1;
    const next = e.key === 'ArrowLeft' ? cur - 1 : e.key === 'ArrowRight' ? cur + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? pts.length - 1 : null;
    if (next === null) { if (e.key === 'Escape') setHover(null); return; }
    e.preventDefault();
    setHover(Math.min(pts.length - 1, Math.max(0, next)));
  };

  const h = hover !== null && g ? pts[hover] : null;
  const tipLeft = h && g ? g.x(h.t) : 0;

  return (
    <Card title={`Account value${data ? ` (${data.mode})` : ''}`} action={
      <div role="group" aria-label="Time range" className="flex gap-1">
        {RANGES.map(r => (
          <button key={r.value} title={r.title} aria-pressed={range === r.value} onClick={() => setRange(r.value)}
            className={cx('min-h-8 rounded-md px-2.5 text-xs', range === r.value ? 'bg-accent text-white' : 'bg-panel-2 text-muted hover:text-text')}>{r.label}</button>
        ))}
      </div>
    }>
      <ErrorBox error={error} />
      {last && (
        <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-2xl font-semibold">{usd(last.v, 2)}</span>
          {change !== null && (
            <span className="text-sm">
              <span className={change > 0 ? 'text-up' : change < 0 ? 'text-down' : 'text-muted'}>
                {change > 0 ? '+' : change < 0 ? '−' : ''}${Math.abs(change).toFixed(2)}{changePct !== null && ` (${changePct > 0 ? '+' : changePct < 0 ? '−' : ''}${Math.abs(changePct).toFixed(2)}%)`}
              </span>
              <span className="text-muted"> since {fmtFull.format(new Date(first.t))}</span>
            </span>
          )}
        </div>
      )}
      <div ref={wrap} className={cx('relative transition-opacity', stale && 'opacity-50')} style={{ height: PLOT_H + AXIS_H }}>
        {data && pts.length < 2 && (
          <div className="flex h-full items-center justify-center text-sm text-muted">Not enough history yet. The account value is recorded every minute.</div>
        )}
        {g && (
          <>
            <svg width={width} height={PLOT_H + AXIS_H} role="img" className="block select-none"
              aria-label={`Account value from ${fmtFull.format(new Date(first.t))} to ${fmtFull.format(new Date(last.t))}: ${usd(first.v, 2)} to ${usd(last.v, 2)}`}>
              {g.ticks.map((v, i) => (
                <g key={v}>
                  <line x1={g.left} x2={g.left + g.plotW} y1={g.y(v)} y2={g.y(v)} stroke="var(--color-line)" strokeWidth={1} shapeRendering="crispEdges" />
                  <text x={g.left - 8} y={g.y(v)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--color-muted)" style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}>{g.labels[i]}</text>
                </g>
              ))}
              {g.xt.map(tk => (
                <text key={tk.t} x={g.x(tk.t)} y={PLOT_H + 16} textAnchor="middle" fontSize={11} fill="var(--color-muted)" style={{ fontVariantNumeric: 'tabular-nums' }}>{tk.label}</text>
              ))}
              <path d={g.area} fill="var(--color-accent)" fillOpacity={0.1} />
              <path d={g.line} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              {!h && <circle cx={g.x(last.t)} cy={g.y(last.v)} r={4} fill="var(--color-accent)" stroke="var(--color-panel)" strokeWidth={2} />}
              {h && (
                <>
                  <line x1={g.x(h.t)} x2={g.x(h.t)} y1={PAD_TOP} y2={PLOT_H} stroke="var(--color-muted)" strokeWidth={1} shapeRendering="crispEdges" />
                  <circle cx={g.x(h.t)} cy={g.y(h.v)} r={4} fill="var(--color-accent)" stroke="var(--color-panel)" strokeWidth={2} />
                </>
              )}
            </svg>
            {/* hit layer: the whole plot finds the nearest time, so the pointer never has to land on the line */}
            <div tabIndex={0} aria-label="Account value chart: use the arrow keys to read values"
              className="absolute top-0 cursor-crosshair rounded outline-none focus-visible:ring-2 focus-visible:ring-accent"
              style={{ left: g.left, width: g.plotW, height: PLOT_H }}
              onPointerMove={e => { const r = e.currentTarget.getBoundingClientRect(); setHover(nearest(e.clientX - r.left + g.left)); }}
              onPointerLeave={() => setHover(null)} onFocus={() => setHover(pts.length - 1)} onBlur={() => setHover(null)} onKeyDown={onKey} />
            {h && (
              <div className="pointer-events-none absolute top-1 rounded-md border border-line bg-panel-2 px-2.5 py-1.5 text-xs shadow-lg"
                style={tipLeft > g.left + g.plotW * 0.6 ? { right: width - tipLeft + 10 } : { left: tipLeft + 10 }}>
                <div className="flex items-center gap-2">
                  <span className="inline-block h-0.5 w-3 rounded bg-accent" aria-hidden />
                  <span className="text-sm font-semibold text-text">{usd(h.v, 2)}</span>
                </div>
                <div className="mt-0.5 text-muted">{fmtFull.format(new Date(h.t))}</div>
              </div>
            )}
          </>
        )}
      </div>
      {pts.length > 1 && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-muted hover:text-text">Show values as a table</summary>
          <div className="mt-2 max-h-64 overflow-y-auto rounded-md border border-line">
            <table className="num w-full">
              <thead className="sticky top-0 bg-panel-2 text-muted"><tr><th className="px-3 py-1.5 text-left font-normal">Time</th><th className="px-3 py-1.5 text-right font-normal">Account value</th></tr></thead>
              <tbody>
                {[...pts].reverse().map(p => (
                  <tr key={p.t} className="border-t border-line"><td className="px-3 py-1">{fmtFull.format(new Date(p.t))}</td><td className="px-3 py-1 text-right">{usd(p.v, 2)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </Card>
  );
}
