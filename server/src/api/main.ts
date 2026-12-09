import pg from 'pg';
import { loadEnv } from '../config/env.js';
import { createPool, dbHealthy } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { logger } from '../lib/logger.js';
import { buildApp } from './app.js';
import { ensureAdmin } from './auth.js';

process.env.SERVICE_NAME = 'api';
const env = loadEnv();
const db = createPool(env.DATABASE_URL, 10);

async function main() {
  for (let i = 0; !(await dbHealthy(db)); i++) {
    logger.warn('waiting for database…');
    await new Promise(r => setTimeout(r, Math.min(30_000, 1000 * 2 ** i)));
  }
  await migrate(db);
  const admin = await ensureAdmin(db, env.ADMIN_USERNAME, env.ADMIN_PASSWORD);
  if (admin === 'missing') logger.warn('No dashboard user exists. Set ADMIN_USERNAME and ADMIN_PASSWORD, or run: npm run cli -- create-user');
  if (admin === 'created') logger.info({ user: env.ADMIN_USERNAME }, 'admin user created');
  const { app, broadcast } = await buildApp({ db, env });

  // relay worker events (pg NOTIFY) to dashboard websockets; reconnect forever
  const relay = async () => {
    for (;;) {
      const c = new pg.Client({ connectionString: env.DATABASE_URL });
      try {
        await c.connect();
        await c.query('LISTEN copytrader');
        c.on('notification', m => broadcast(m.payload ?? '{}'));
        await new Promise<void>(res => c.on('error', () => res()).on('end', () => res()));
      } catch (e) { logger.warn({ err: (e as Error).message }, 'event relay disconnected'); }
      await c.end().catch(() => {});
      await new Promise(r => setTimeout(r, 3000));
    }
  };
  void relay();

  await app.listen({ port: env.API_PORT, host: env.API_HOST });
  logger.info({ port: env.API_PORT }, 'API listening');
  const shutdown = async () => { await app.close(); await db.end(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(e => { logger.fatal({ err: e.message }, 'api failed to start'); process.exit(1); });
