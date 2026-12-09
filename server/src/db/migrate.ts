import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type pg from 'pg';
import { logger } from '../lib/logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** migrations/ lives at <server>/migrations both from src/db and dist/db. */
export const MIGRATIONS_DIR = path.resolve(here, '..', '..', 'migrations');

/**
 * Apply pending *.sql migrations in lexical order, each in its own transaction.
 * A Postgres advisory lock prevents API and worker racing on startup.
 */
export async function migrate(pool: pg.Pool, dir = MIGRATIONS_DIR): Promise<string[]> {
  const c = await pool.connect();
  const applied: string[] = [];
  try {
    await c.query('SELECT pg_advisory_lock(727274)');
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
    const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(path.join(dir, f), 'utf8');
      await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
        await c.query('COMMIT');
        applied.push(f);
        logger.info({ migration: f }, 'migration applied');
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    try { await c.query('SELECT pg_advisory_unlock(727274)'); } catch { /* ignore */ }
    c.release();
  }
  return applied;
}
