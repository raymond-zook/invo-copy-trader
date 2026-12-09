import pg from 'pg';
import { loadEnv, resetEnvCache } from '../../src/config/env.js';
import { createPool } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';
import { baseContext } from '../../src/worker/bootstrap.js';
import { PaperExchange, type PaperFaults } from '../../src/exchange/paper.js';
import { InvoClient } from '../../src/invo/client.js';
import type { Ctx } from '../../src/core/context.js';
import type { AssetMeta } from '../../src/exchange/types.js';
import { FakeInvo } from '../../src/simulation/fake-invo.js';

export const META: AssetMeta[] = [
  { name: 'BTC', index: 0, szDecimals: 5, maxLeverage: 40 },
  { name: 'ETH', index: 1, szDecimals: 4, maxLeverage: 25 },
  { name: 'SOL', index: 2, szDecimals: 2, maxLeverage: 20 },
  { name: 'DOGE', index: 3, szDecimals: 0, maxLeverage: 10 },
];

export class FakeMarket {
  mids: Record<string, number> = { BTC: 100000, ETH: 3500, SOL: 140, DOGE: 0.2 };
  async meta() { return META; }
  async allMids() { return { ...this.mids }; }
}

export interface TestEnv {
  ctx: Ctx;
  db: pg.Pool;
  market: FakeMarket;
  invo: FakeInvo;
  paper: PaperExchange;
  setFaults(f: PaperFaults | undefined): void;
  clock: { now: Date };
  close(): Promise<void>;
}

/** Fresh schema + context wired to paper exchange, fake market data and a fake Invo HTTP API. */
export async function makeTestEnv(): Promise<TestEnv> {
  resetEnvCache();
  const env = loadEnv();
  const admin = new pg.Client({ connectionString: env.DATABASE_URL });
  await admin.connect();
  await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await admin.end();
  const db = createPool(env.DATABASE_URL, 5);
  await migrate(db);
  const ctx = baseContext(db, env);
  const market = new FakeMarket();
  const paper = new PaperExchange(db, market, { initialBalance: 1000, takerFeeRate: 0.00045, builderFeeRate: 0.000035, simulatedSlippageBps: 0 });
  await paper.ensureAccount();
  ctx.exchanges.paper = paper;
  const invo = new FakeInvo();
  ctx.invo = new InvoClient({ baseUrl: 'https://invo.test', appVersion: '0.0.75', fetchImpl: invo.fetch }, { getRefreshToken: async () => invo.refreshToken });
  const clock = { now: new Date() };
  ctx.now = () => clock.now;
  ctx.sleep = async () => {};
  return {
    ctx, db, market, invo, paper, clock,
    setFaults: f => paper.setFaults(f),
    close: () => db.end(),
  };
}

/** Configure settings for deterministic tests and start trading. */
export async function setupTrading(t: TestEnv, patch: Record<string, any> = {}) {
  await t.ctx.settings.update('trading', { mode: 'paper', sizingMode: 'fixed_usd', fixedUsd: 50, maxLeverage: 20, ...(patch.trading ?? {}) }, 'test');
  await t.ctx.settings.update('execution', { retryDelayMs: 100, executionTimeoutSec: 3, ...(patch.execution ?? {}) }, 'test');
  if (patch.risk) await t.ctx.settings.update('risk', patch.risk, 'test');
  await t.ctx.state.setTradingState('running', 'test', 'test');
}
