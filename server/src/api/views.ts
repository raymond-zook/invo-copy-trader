import type pg from 'pg';
import { n } from '../db/pool.js';
import type { CredentialStore } from '../crypto/credentials.js';
import type { Env } from '../config/env.js';
import { HlInfo, HL_URLS } from '../hyperliquid/client.js';
import { PaperExchange } from '../exchange/paper.js';
import type { AccountState, TradingMode } from '../exchange/types.js';
import { activePositions, mapPosition } from '../positions/manager.js';
import { realizedSince, startOfUtcDay, unrealizedOf } from '../risk/metrics.js';
import { StateStore } from '../state/store.js';
import { SettingsService } from '../settings/service.js';
import { FILL_TOTALS_SQL, copyReturn } from '../positions/returns.js';
import { liquidationDistancePct } from '../positions/liquidation-watch.js';
import { errMsg } from '../lib/util.js';

/**
 * Read-only views for the dashboard. Account and position data are read from the
 * EXCHANGE (Hyperliquid info API, or the paper ledger) — not from our own records —
 * so the dashboard reflects actual exchange state (acceptance criterion 9).
 */
/** Hyperliquid's base taker fee (the paper exchange charges the same). */
const TAKER_FEE_RATE = 0.00045;

/**
 * What an open copy is worth at the current mid price (an estimate: a real close fills at the bid/ask,
 * with slippage). value = size × price now; margin = the isolated margin put up at entry (entry value ÷
 * leverage); back = what closing now would return to free cash (margin + unrealised P&L − closing fee);
 * net = the copy's result if closed now (realised so far + unrealised − fees paid − closing fee).
 */
export function estimateValue(p: { size: number; entry_price: number | null; leverage: number | null; realized_pnl: number; fees: number },
  mid: number | null, upnl: number | null, closeFeeRate: number) {
  if (mid === null || upnl === null || !p.entry_price || !(p.size > 0)) return null;
  const value = p.size * mid;
  const entryValue = p.size * p.entry_price;
  const margin = entryValue / Math.max(1, p.leverage ?? 1);
  const closeFee = value * closeFeeRate;
  return {
    value, entryValue, margin, closeFee,
    back: margin + upnl - closeFee,
    net: p.realized_pnl + upnl - p.fees - closeFee,
    priceChangePct: ((mid - p.entry_price) / p.entry_price) * 100,
  };
}

export class Views {
  private cache = new Map<string, { at: number; v: unknown }>();
  readonly mainnetInfo = new HlInfo(HL_URLS.mainnet);
  readonly paper: PaperExchange;
  constructor(private db: pg.Pool, private env: Env, private creds: CredentialStore) {
    this.paper = new PaperExchange(db, this.mainnetInfo, { initialBalance: 1000, takerFeeRate: 0.00045, builderFeeRate: 0, simulatedSlippageBps: 0 });
  }

  private async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const c = this.cache.get(key);
    if (c && Date.now() - c.at < ttlMs) return c.v as T;
    const v = await fn();
    this.cache.set(key, { at: Date.now(), v });
    return v;
  }

  async account(mode: TradingMode): Promise<{ account: AccountState | null; error: string | null }> {
    try {
      return await this.cached(`acct:${mode}`, 3000, async () => {
        if (mode === 'paper') return { account: await this.paper.getAccount(), error: null };
        const wallet = await this.creds.get('hl_wallet_address');
        if (!wallet) return { account: null, error: 'wallet address not configured' };
        const info = new HlInfo(HL_URLS[this.env.HL_NETWORK]);
        return { account: await info.clearinghouseState(wallet), error: null };
      });
    } catch (e) {
      return { account: null, error: errMsg(e) };
    }
  }

  async mids(): Promise<Record<string, number>> {
    try { return await this.cached('mids', 3000, () => this.mainnetInfo.allMids()); } catch { return {}; }
  }

  async performance(mode: TradingMode) {
    const now = new Date();
    const day = startOfUtcDay(now);
    const week = new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * 86400_000);
    const [d, w, l] = await Promise.all([realizedSince(this.db, mode, day), realizedSince(this.db, mode, week), realizedSince(this.db, mode, null)]);
    const stats = (await this.db.query(
      `SELECT COUNT(*) FILTER (WHERE status='closed') AS closed,
              COUNT(*) FILTER (WHERE status='closed' AND realized_pnl - fees > 0) AS wins,
              COALESCE(SUM(fees),0) AS fees
         FROM positions WHERE mode=$1`, [mode])).rows[0];
    const closed = Number(stats.closed);
    return { realizedToday: d, realizedWeek: w, realizedLifetime: l, closedPositions: closed, winRate: closed ? (Number(stats.wins) / closed) * 100 : null, feesLifetime: n(stats.fees) };
  }

  async health() {
    const state = new StateStore(this.db);
    const [hb, invo, hl, feed, rec, ts] = await Promise.all([
      state.get<any>('heartbeat'), state.get<any>('sync_invo'), state.get<any>('sync_hyperliquid'), state.get<any>('sync_feed'),
      state.get<any>('reconcile_status'), state.getTradingState(),
    ]);
    const age = hb?.at ? (Date.now() - new Date(hb.at).getTime()) / 1000 : null;
    return {
      worker: { alive: age !== null && age < this.env.WORKER_STALE_SEC && !hb?.clean, lastHeartbeat: hb?.at ?? null, version: hb?.version ?? null, loops: hb?.loops ?? [] },
      invo: invo ?? null, hyperliquid: hl ?? null, feed: feed ?? null,
      reconcile: rec ?? null, tradingState: ts, database: true,
    };
  }

  async overview() {
    const settings = await new SettingsService(this.db).getAll();
    const mode = settings.trading.mode;
    const [acct, perf, health, mids] = await Promise.all([this.account(mode), this.performance(mode), this.health(), this.mids()]);
    const copies = await activePositions(this.db, mode);
    const followed = Number((await this.db.query(`SELECT COUNT(*) c FROM followed_traders WHERE status='active'`)).rows[0].c);
    const recent = (await this.db.query(
      `SELECT e.*, s.coin, s.direction, s.invo_user_id, t.username FROM executions e JOIN signals s ON s.id=e.signal_id
         LEFT JOIN traders t ON t.id=s.trader_id WHERE e.mode=$1 ORDER BY e.id DESC LIMIT 10`, [mode])).rows;
    return {
      mode, liveConfirmed: settings.trading.liveConfirmed, hlNetwork: this.env.HL_NETWORK,
      account: acct.account, accountError: acct.error,
      unrealizedCopies: unrealizedOf(copies, mids),
      performance: perf, followedTraders: followed, openPositions: copies.filter(p => p.status !== 'opening').length,
      needsReview: copies.filter(p => p.status === 'needs_review' || p.management === 'manual_review').length,
      recentExecutions: recent, health,
    };
  }

  /** Copies merged with live exchange positions (and exchange positions not owned by any copy). */
  async positions(status: 'open' | 'closed', mode?: TradingMode, limit = 100) {
    const st = await new SettingsService(this.db).getAll();
    const m = mode ?? st.trading.mode;
    // closing fee estimate: Hyperliquid's base taker fee, plus Invo's builder fee when orders carry it
    const builderOn = !!this.env.HL_BUILDER_ADDRESS && st.execution.invoRecordPositions;
    const closeFeeRate = TAKER_FEE_RATE + (builderOn ? this.env.HL_BUILDER_FEE_TENTHS_BPS / 100_000 : 0);
    const rows = (await this.db.query(
      `SELECT p.*, ft.*, t.invo_user_id, t.username, t.avatar_color, left(md5(t.avatar_url), 12) AS avatar_v, sp.entry_price AS source_entry_price, sp.leverage AS source_leverage, sp.status AS source_status,
              sp.base_id AS source_base_id, sp.base_short_id AS source_base_short_id, sp.last_size AS source_size, sp.closed_at AS source_closed_at,
              sp.portfolio_id
         FROM positions p JOIN traders t ON t.id=p.trader_id JOIN source_positions sp ON sp.id=p.source_position_id
         CROSS JOIN LATERAL (${FILL_TOTALS_SQL}) ft
        WHERE p.mode=$1 AND ${status === 'open' ? `p.status IN ('opening','open','closing','needs_review')` : `p.status IN ('closed','failed')`}
        ORDER BY ${status === 'open' ? 'p.opened_at' : 'p.closed_at DESC NULLS LAST'} LIMIT $2`, [m, limit])).rows;
    const mids = await this.mids();
    const { account, error } = status === 'open' ? await this.account(m) : { account: null, error: null };
    const items = rows.map(r => {
      const p = mapPosition(r);
      const mid = mids[p.coin] ?? null;
      const upnl = mid && p.entry_price ? (p.direction === 'long' ? 1 : -1) * p.size * (mid - p.entry_price) : null;
      const ex = account?.positions.find(x => x.coin === p.coin) ?? null;
      const { bought_value: _bv, bought_size: _bs, sold_value: _sv, sold_size: _ss, ...row } = r;
      const sameSide = !!ex && Math.sign(ex.szi) === (p.direction === 'long' ? 1 : -1);
      return {
        ...row, size: p.size, entry_price: p.entry_price, leverage: p.leverage, realized_pnl: p.realized_pnl, fees: p.fees,
        source_entry_price: n(r.source_entry_price), source_leverage: n(r.source_leverage), source_size: n(r.source_size),
        mark_price: mid, unrealized_pnl: upnl, exchange: ex,
        estimate: status === 'open' ? estimateValue(p, mid, upnl, closeFeeRate) : null,
        // how far the exchange position's liquidation price is from the price now
        liquidation: status === 'open' && sameSide && ex!.liquidationPx && mid
          ? { price: ex!.liquidationPx, distancePct: liquidationDistancePct(p.direction, mid, ex!.liquidationPx) } : null,
        // what a closed copy returned on its margin
        result: status === 'closed' ? copyReturn(r) : null,
      };
    });
    const owned = new Set(rows.map(r => r.coin));
    const unmanaged = account?.positions.filter(p => !owned.has(p.coin)) ?? [];
    return { mode: m, items, unmanagedExchangePositions: unmanaged, exchangeError: error, liquidationWarningPct: st.notifications.liquidationWarningPct };
  }

  /**
   * Account value over time (equity snapshots, one a minute) for the current mode, at most ~400
   * points: each point is the last snapshot of its time bucket.
   */
  async equity(range: '1d' | '7d' | '30d' | 'all', mode?: TradingMode) {
    const m = mode ?? (await new SettingsService(this.db).getAll()).trading.mode;
    const now = Date.now();
    const spanMs = ({ '1d': 86400_000, '7d': 7 * 86400_000, '30d': 30 * 86400_000 } as Record<string, number>)[range];
    // buckets sized to the history actually in the range, so a young account still gets a detailed line
    const rangeStart = new Date(spanMs ? now - spanMs : 0);
    const first = (await this.db.query(`SELECT min(created_at) AS t FROM equity_snapshots WHERE mode=$1 AND created_at >= $2`, [m, rangeStart])).rows[0]?.t;
    const from = first ? new Date(first) : rangeStart;
    const bucketSec = Math.max(60, Math.ceil((now - from.getTime()) / 1000 / 400 / 60) * 60);
    const rows = (await this.db.query(
      `SELECT max(created_at) AS t, (array_agg(equity ORDER BY created_at DESC))[1] AS equity
         FROM equity_snapshots WHERE mode=$1 AND created_at >= $2
        GROUP BY floor(extract(epoch FROM created_at) / $3::int) ORDER BY 1`, [m, from, bucketSec])).rows;
    const points = rows.map(r => ({ t: new Date(r.t).getTime(), v: Number(r.equity) })).filter(x => Number.isFinite(x.v));
    return { mode: m, range, from: from.toISOString(), bucketSec, points };
  }
}
