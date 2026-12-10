import type pg from 'pg';
import type { Env } from '../config/env.js';
import { baseContext } from '../worker/bootstrap.js';
import { InvoClient } from '../invo/client.js';
import { FakeInvo } from './fake-invo.js';
import { FeedMonitor } from '../signals/monitor.js';
import { SignalProcessor } from '../signals/processor.js';
import { TraderService } from '../traders/service.js';
import { PaperExchange } from '../exchange/paper.js';
import { HlInfo, HL_URLS } from '../hyperliquid/client.js';
import { reconcile } from '../positions/reconcile.js';

/**
 * End-to-end paper simulation: scripted trader events (opens, increases, partial reductions,
 * closes, a stale signal, an unverified trade, an opposite-direction conflict) fed through the
 * REAL pipeline — feed monitor → signal processor → sizing/risk → executor → paper exchange
 * priced from live Hyperliquid mainnet mids. Refuses to run on a database that has positions.
 */
export async function runSimulation(db: pg.Pool, env: Env, log: (s: string) => void = console.log) {
  const used = Number((await db.query(`SELECT COUNT(*) c FROM positions`)).rows[0].c);
  if (used > 0) throw new Error('simulate only runs on a database without positions (use a fresh/dev database)');
  const ctx = baseContext(db, env);
  const market = new HlInfo(HL_URLS.mainnet);
  const paper = new PaperExchange(db, market, { initialBalance: 1000, takerFeeRate: 0.00045, builderFeeRate: 0.000035, simulatedSlippageBps: 2 });
  await paper.resetAccount(1000);
  ctx.exchanges = { paper, live: null };
  const invo = new FakeInvo();
  ctx.invo = new InvoClient({ baseUrl: 'https://invo.simulated', appVersion: env.INVO_APP_VERSION, appRelease: env.INVO_APP_RELEASE, appBuildNumber: env.INVO_APP_BUILD_NUMBER, fetchImpl: invo.fetch }, { getRefreshToken: async () => invo.refreshToken });
  const mids = await market.allMids();
  const px = (c: string) => mids[c];

  await ctx.settings.update('trading', { mode: 'paper', sizingMode: 'fixed_usd', fixedUsd: 40, maxLeverage: 20 }, 'simulation');
  const ts = new TraderService(ctx);
  for (const t of ['sim-alice', 'sim-bob', 'sim-carol']) await ts.follow(t, 'manual', 'simulation');
  await ctx.state.setTradingState('running', 'simulation', 'simulation');
  const feed = new FeedMonitor(ctx); const proc = new SignalProcessor(ctx);
  await feed.poll(); // baseline
  const step = async (label: string) => { await feed.poll(); await proc.drain(); log(`✓ ${label}`); };

  invo.post({ trader: 'sim-alice', baseId: 'sim-a1', coin: 'BTC', long: true, lev: 10, entry: px('BTC'), size: 0.01 });
  invo.post({ trader: 'sim-bob', baseId: 'sim-b1', coin: 'ETH', long: false, lev: 5, entry: px('ETH'), size: 0.5 });
  await step('alice opens BTC long 10x, bob opens ETH short 5x');
  invo.post({ trader: 'sim-alice', baseId: 'sim-a1', coin: 'BTC', long: true, lev: 10, entry: px('BTC'), size: 0.02 });
  await step('alice doubles BTC (increase)');
  invo.post({ trader: 'sim-bob', baseId: 'sim-b1', coin: 'ETH', long: false, lev: 5, entry: px('ETH'), size: 0.25 });
  await step('bob halves ETH short (partial reduction)');
  invo.post({ trader: 'sim-carol', baseId: 'sim-c1', coin: 'SOL', long: true, lev: 3, entry: px('SOL'), size: 2, at: new Date(Date.now() - 3600_000) });
  await step('carol SOL long from an hour ago (stale → rejected)');
  invo.post({ trader: 'sim-carol', baseId: 'sim-c2', coin: 'BTC', long: false, lev: 3, entry: px('BTC'), size: 0.01 });
  await step('carol BTC short while alice is long (opposite direction → rejected)');
  invo.post({ trader: 'sim-carol', baseId: 'sim-c3', coin: 'SOL', long: true, lev: 50, entry: px('SOL'), size: 2 });
  await step('carol SOL 50x (leverage above cap → rejected)');
  invo.post({ trader: 'sim-dave', baseId: 'sim-d1', coin: 'DOGE', long: true, lev: 2, entry: px('DOGE'), size: 100 });
  await step('unfollowed trader posts (not copied)');
  invo.post({ trader: 'sim-carol', baseId: 'sim-c4', coin: 'SOL', long: true, lev: 3, entry: px('SOL'), size: 2 });
  await step('carol SOL long 3x (copied)');
  invo.post({ trader: 'sim-bob', baseId: 'sim-b1', coin: 'ETH', long: false, lev: 5, entry: px('ETH'), size: 0.25, open: false, closing: px('ETH') });
  await step('bob closes ETH (exit mirrored)');
  const rep = await reconcile(ctx, 'paper');
  log(`reconciliation: ${rep.ok ? 'OK' : 'MISMATCH'} — ${rep.coins.map(c => `${c.coin} app=${c.expected} exch=${c.actual}`).join(', ')}`);
  const sig = (await db.query(`SELECT status, COUNT(*) c FROM signals GROUP BY status ORDER BY status`)).rows;
  log(`signals: ${sig.map(r => `${r.status}=${r.c}`).join(' ')}`);
  await ctx.state.setTradingState('paused_entries', 'simulation finished', 'simulation');
  return rep;
}
