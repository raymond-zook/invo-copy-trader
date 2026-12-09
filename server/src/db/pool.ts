import pg from 'pg';
import { logger } from '../lib/logger.js';

// numeric → string by default; we parse explicitly. int8 (bigserial ids) → number is safe for our ranges.
pg.types.setTypeParser(20, (v: string) => parseInt(v, 10));

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(connectionString: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
  pool.on('error', err => logger.error({ err: err.message }, 'postgres pool error'));
  return pool;
}

/** Run fn inside a transaction; rolls back on throw. */
export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch { /* connection may be dead */ }
    throw e;
  } finally {
    c.release();
  }
}

export async function dbHealthy(pool: pg.Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/** numeric column → number|null */
export function n(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}
