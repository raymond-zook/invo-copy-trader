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
import { errMsg } from '../lib/util.js';

/**
 * Read-only views for the dashboard. Account and position data are read from the
 * EXCHANGE (Hyperliquid info API, or the paper ledger) — not from our own records —
 * so the dashboard reflects actual exchange state (acceptance criterion 9).
 */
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
    const m = mode ?? (await new SettingsService(this.db).getAll()).trading.mode;
    const rows = (await this.db.query(
      `SELECT p.*, t.invo_user_id, t.username, sp.entry_price AS source_entry_price, sp.leverage AS source_leverage, sp.status AS source_status,
              sp.base_id AS source_base_id, sp.base_short_id AS source_base_short_id, sp.last_size AS source_size, sp.closed_at AS source_closed_at,
              sp.portfolio_id
         FROM positions p JOIN traders t ON t.id=p.trader_id JOIN source_positions sp ON sp.id=p.source_position_id
        WHERE p.mode=$1 AND ${status === 'open' ? `p.status IN ('opening','open','closing','needs_review')` : `p.status IN ('closed','failed')`}
        ORDER BY ${status === 'open' ? 'p.opened_at' : 'p.closed_at DESC NULLS LAST'} LIMIT $2`, [m, limit])).rows;
    const mids = await this.mids();
    const { account, error } = status === 'open' ? await this.account(m) : { account: null, error: null };
    const items = rows.map(r => {
      const p = mapPosition(r);
      const mid = mids[p.coin] ?? null;
      const upnl = mid && p.entry_price ? (p.direction === 'long' ? 1 : -1) * p.size * (mid - p.entry_price) : null;
      const ex = account?.positions.find(x => x.coin === p.coin) ?? null;
      return {
        ...r, size: p.size, entry_price: p.entry_price, leverage: p.leverage, realized_pnl: p.realized_pnl, fees: p.fees,
        source_entry_price: n(r.source_entry_price), source_leverage: n(r.source_leverage), source_size: n(r.source_size),
        mark_price: mid, unrealized_pnl: upnl, exchange: ex,
      };
    });
    const owned = new Set(rows.map(r => r.coin));
    const unmanaged = account?.positions.filter(p => !owned.has(p.coin)) ?? [];
    return { mode: m, items, unmanagedExchangePositions: unmanaged, exchangeError: error };
  }
}
