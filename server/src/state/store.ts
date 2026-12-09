import type pg from 'pg';
import type { Queryable } from '../db/pool.js';

export type TradingStateName = 'running' | 'paused_entries' | 'emergency_stop';

export interface TradingState {
  state: TradingStateName;
  reason: string;
  changedAt: string;
  changedBy: string;
  /** automatic pauses (risk / reconcile) record what triggered them */
  auto?: boolean;
}

export const INITIAL_TRADING_STATE: TradingState = {
  state: 'paused_entries', reason: 'Not started yet — press Start trading', changedAt: new Date(0).toISOString(), changedBy: 'system',
};

export class StateStore {
  constructor(private db: pg.Pool) {}

  async get<T>(key: string, q: Queryable = this.db): Promise<T | null> {
    const r = (await q.query('SELECT value FROM worker_state WHERE key=$1', [key])).rows[0];
    return r ? (r.value as T) : null;
  }

  async set(key: string, value: unknown, q: Queryable = this.db): Promise<void> {
    await q.query(`INSERT INTO worker_state(key, value, updated_at) VALUES ($1,$2,now())
      ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now()`, [key, JSON.stringify(value)]);
  }

  async getTradingState(): Promise<TradingState> {
    return (await this.get<TradingState>('trading_state')) ?? INITIAL_TRADING_STATE;
  }

  async setTradingState(state: TradingStateName, reason: string, by: string, auto = false): Promise<TradingState> {
    const ts: TradingState = { state, reason, changedAt: new Date().toISOString(), changedBy: by, auto };
    await this.set('trading_state', ts);
    await this.db.query('INSERT INTO audit_log(actor, action, target, data) VALUES ($1,$2,$3,$4)',
      [by, 'trading_state', state, JSON.stringify({ reason, auto })]);
    await this.db.query(`SELECT pg_notify('copytrader', $1)`, [JSON.stringify({ type: 'trading_state', state })]);
    return ts;
  }

  async markSync(kind: 'invo' | 'hyperliquid' | 'feed' | 'reconcile', ok: boolean, detail?: string) {
    const key = `sync_${kind}`;
    const prev = (await this.get<any>(key)) ?? {};
    const now = new Date().toISOString();
    await this.set(key, ok
      ? { ...prev, lastSuccessAt: now, lastAttemptAt: now, lastError: null, consecutiveFailures: 0 }
      : { ...prev, lastAttemptAt: now, lastError: detail ?? 'error', consecutiveFailures: (prev.consecutiveFailures ?? 0) + 1 });
  }
}
