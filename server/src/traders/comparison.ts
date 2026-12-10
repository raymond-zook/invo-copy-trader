import type pg from 'pg';
import { FILL_TOTALS_SQL, copyReturn } from '../positions/returns.js';

export interface ComparedTrade {
  positionId: string; coin: string; direction: string; leverage: number | null;
  openedAt: string; closedAt: string | null; closeReason: string | null;
  /** the trader's price move (their entry → their close), in the trade's direction, % */
  traderMovePct: number | null;
  /** your copy's price move (average entry → average exit), % */
  copyMovePct: number | null;
  /** how much worse your prices were than the trader's: trader move − your move, % */
  gapPct: number | null;
  /** fees ÷ entry value, % */
  feesPct: number | null;
  /** your result after fees, $ */
  net: number;
  /** your result on the margin put up, % */
  returnPct: number | null;
  /** false when the trader's trade is still open or prices are missing (e.g. a copy you closed yourself) */
  comparable: boolean;
}

export interface TraderComparison {
  mode: string;
  compared: number;
  notCompared: number;
  traderWins: number;
  copyWins: number;
  /** trades the trader made money on that your copy lost */
  winsLost: number;
  avgTraderMovePct: number | null;
  /** median size of the trader's moves (either way), % */
  typicalMovePct: number | null;
  avgFeesPct: number | null;
  avgGapPct: number | null;
  /** fees + worse prices, per trade, % */
  avgCostPct: number | null;
  net: number;
  fees: number;
  verdict: string;
  trades: ComparedTrade[];
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
function median(xs: number[]) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const pct = (x: number) => `${x.toFixed(2)}%`;

/**
 * The trader's own results on the trades you copied, next to your copies' results: how often each
 * made money, how big the trader's moves are, and what a copy costs (fees plus worse prices than the
 * trader got). Copies whose trader's trade has not closed (or lacks prices) are listed, not compared.
 */
export async function compareTrader(db: Pick<pg.Pool, 'query'>, traderId: string, mode: string, limit = 100): Promise<TraderComparison> {
  const rows = (await db.query(
    `SELECT p.id, p.coin, p.direction, p.leverage, p.realized_pnl, p.fees, p.opened_at, p.closed_at, p.close_reason,
            sp.entry_price AS src_entry, sp.closing_price AS src_exit, sp.status AS src_status, ft.*
       FROM positions p JOIN source_positions sp ON sp.id=p.source_position_id
       CROSS JOIN LATERAL (${FILL_TOTALS_SQL}) ft
      WHERE p.trader_id=$1 AND p.mode=$2 AND p.status='closed'
      ORDER BY p.closed_at DESC NULLS LAST`, [traderId, mode])).rows;
  const trades: ComparedTrade[] = rows.map(r => {
    const side = r.direction === 'short' ? -1 : 1;
    const se = Number(r.src_entry), sx = Number(r.src_exit);
    const traderMovePct = r.src_status === 'closed' && se > 0 && sx > 0 ? (side * (sx - se) / se) * 100 : null;
    const cr = copyReturn(r);
    const comparable = traderMovePct !== null && cr.movePct !== null && cr.feesPct !== null;
    return {
      positionId: r.id, coin: r.coin, direction: r.direction, leverage: r.leverage === null ? null : Number(r.leverage),
      openedAt: r.opened_at, closedAt: r.closed_at, closeReason: r.close_reason,
      traderMovePct, copyMovePct: cr.movePct,
      gapPct: comparable ? traderMovePct! - cr.movePct! : null,
      feesPct: cr.feesPct, net: cr.net, returnPct: cr.returnPct, comparable,
    };
  });
  const c = trades.filter(t => t.comparable);
  const n = c.length;
  const traderWins = c.filter(t => t.traderMovePct! > 0).length;
  const copyWins = c.filter(t => t.net > 0).length;
  const winsLost = c.filter(t => t.traderMovePct! > 0 && t.net <= 0).length;
  const avgFeesPct = avg(c.map(t => t.feesPct!));
  const avgGapPct = avg(c.map(t => t.gapPct!));
  const avgCostPct = avgFeesPct === null || avgGapPct === null ? null : avgFeesPct + avgGapPct;
  const typicalMovePct = median(c.map(t => Math.abs(t.traderMovePct!)));
  const net = c.reduce((s, t) => s + t.net, 0);
  const fees = rows.filter((_, i) => trades[i].comparable).reduce((s, r) => s + Number(r.fees ?? 0), 0);

  let verdict: string;
  if (n === 0) verdict = 'No closed copies to compare yet.';
  else if (n < 5) verdict = `Only ${n} closed ${n === 1 ? 'copy' : 'copies'} to compare so far: too few to judge.`;
  else if (net > 0) {
    verdict = `Copying this trader is making money: +$${net.toFixed(2)} after fees over ${n} trades.`;
    if (winsLost >= Math.max(2, 0.2 * n)) verdict += ` Costs still turned ${winsLost} of their winning trades into losses for you.`;
  } else if (traderWins / n >= 0.5 && winsLost >= Math.max(2, 0.2 * n)) {
    verdict = `Costs are eating this trader's gains: in ${winsLost} of ${n} trades they made money but your copy lost.`
      + (typicalMovePct !== null && avgCostPct !== null ? ` Their typical move is ${pct(typicalMovePct)}, and a copy costs about ${pct(avgCostPct)}.` : '');
  } else if (traderWins / n < 0.5) {
    verdict = `The trader's own trades are mostly losing too: ${traderWins} of ${n} went their way.`;
  } else {
    verdict = `Your copies are losing although ${traderWins} of ${n} of the trader's trades went their way. Compare the moves below.`;
  }

  return {
    mode, compared: n, notCompared: trades.length - n, traderWins, copyWins, winsLost,
    avgTraderMovePct: avg(c.map(t => t.traderMovePct!)), typicalMovePct, avgFeesPct, avgGapPct, avgCostPct,
    net, fees, verdict, trades: trades.slice(0, limit),
  };
}
