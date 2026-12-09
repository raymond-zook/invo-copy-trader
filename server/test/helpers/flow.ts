import type { TestEnv } from './harness.js';
import { FeedMonitor } from '../../src/signals/monitor.js';
import { SignalProcessor } from '../../src/signals/processor.js';
import { TraderService } from '../../src/traders/service.js';
import { n } from '../../src/db/pool.js';

export async function baseline(t: TestEnv) { await new FeedMonitor(t.ctx).poll(); }

export async function cycle(t: TestEnv) {
  const r = await new FeedMonitor(t.ctx).poll();
  await new SignalProcessor(t.ctx).drain();
  return r;
}

export async function follow(t: TestEnv, id = 'trader1') { return new TraderService(t.ctx).follow(id, 'manual', 'test'); }

export async function paperSzi(t: TestEnv, coin: string): Promise<number> {
  const r = (await t.db.query('SELECT szi FROM paper_positions WHERE coin=$1', [coin])).rows[0];
  return r ? n(r.szi)! : 0;
}

export async function positions(t: TestEnv) {
  return (await t.db.query('SELECT * FROM positions ORDER BY opened_at')).rows.map(r => ({ ...r, size: n(r.size)! }));
}

export async function signals(t: TestEnv) {
  return (await t.db.query('SELECT id, event_type, status, status_reason, source_event_key FROM signals ORDER BY id')).rows;
}

export async function orders(t: TestEnv) {
  return (await t.db.query('SELECT * FROM orders ORDER BY created_at')).rows.map(r => ({ ...r, size: n(r.size)!, filled_size: n(r.filled_size)! }));
}
