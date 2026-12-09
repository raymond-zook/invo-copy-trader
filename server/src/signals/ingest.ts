import type pg from 'pg';
import { type ParsedFeedSignal, sourceEventKey } from '../invo/parse.js';

/**
 * Insert a detected source event. Idempotent on source_event_key: a duplicate returns null.
 * This single INSERT is the durability point — once committed, the signal survives restarts.
 */
export async function insertSignal(
  db: pg.Pool | pg.PoolClient, s: ParsedFeedSignal, origin: 'feed' | 'trade_poll' | 'backfill' | 'simulation' | 'reconcile' | 'portfolio',
  initial: { status?: 'detected' | 'ignored'; reason?: string } = {},
): Promise<number | null> {
  const key = sourceEventKey(s);
  const trader = (await db.query('SELECT id FROM traders WHERE invo_user_id=$1', [s.invoUserId])).rows[0];
  const r = await db.query(
    `INSERT INTO signals(source_event_key, trader_id, invo_user_id, portfolio_id, source_post_id, source_update_id, source_base_id,
       source_base_short_id, coin, direction, event_type, source_leverage, source_entry_price, source_closing_price, source_size,
       verified, signal_time, origin, status, status_reason, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
     ON CONFLICT (source_event_key) DO NOTHING RETURNING id`,
    [key, trader?.id ?? null, s.invoUserId, s.portfolioId, s.postId, s.updateId, s.baseId, s.baseShortId, s.coin, s.direction,
      s.kind === 'close' ? 'close' : 'unknown', s.leverage, s.entryPrice, s.closingPrice, s.size, s.verified, s.signalTime, origin,
      initial.status ?? 'detected', initial.reason ?? null, JSON.stringify(s.raw ?? null)],
  );
  const id = r.rows[0]?.id ?? null;
  if (id !== null) {
    await db.query('INSERT INTO signal_events(signal_id, to_status, message) VALUES ($1,$2,$3)', [id, initial.status ?? 'detected', initial.reason ?? `detected via ${origin}`]);
  }
  return id;
}
