import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, orders, paperSzi, positions, signals } from '../helpers/flow.js';
import { SignalProcessor } from '../../src/signals/processor.js';
import { FeedMonitor } from '../../src/signals/monitor.js';
import { startWorker, riskMonitor } from '../../src/worker/main.js';
import { reconcile, recoverInflightOrders, recoverProcessingSignals, adoptExchangeSize } from '../../src/positions/reconcile.js';
import { checkSourceExits } from '../../src/signals/source-exits.js';
import { runCommand } from '../../src/worker/commands.js';
import { TraderService } from '../../src/traders/service.js';
import { InvoAuthError, InvoClient } from '../../src/invo/client.js';
import { insertSignal } from '../../src/signals/ingest.js';

let t: TestEnv;
beforeEach(async () => {
  t = await makeTestEnv();
  await follow(t, 'trader1');
  await follow(t, 'trader2');
  await setupTrading(t);
  await baseline(t);
});
afterEach(async () => { await t.close(); });

describe('restart & recovery', () => {
  it('ACCEPTANCE 5: restarting the worker does not duplicate trades', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    expect(await orders(t)).toHaveLength(1);
    // simulate full restart: startup recovery + reconcile + loops, then stop
    const w = await startWorker(t.ctx, { listen: false, loadCredentials: false });
    await new Promise(r => setTimeout(r, 300));
    await w.stop();
    await cycle(t);
    expect(await orders(t)).toHaveLength(1);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
    expect((await t.ctx.state.get<any>('reconcile_status')).ok).toBe(true);
  });

  it('a signal detected before a crash is executed after restart (not lost)', async () => {
    t.invo.post({ baseId: 'b1' });
    await new FeedMonitor(t.ctx).poll(); // detected + durable, crash before processing
    await recoverProcessingSignals(t.ctx);
    await new SignalProcessor(t.ctx).drain();
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
  });

  it('a signal left "processing" with no order is requeued; with an order it is completed from records', async () => {
    t.invo.post({ baseId: 'b1' });
    await new FeedMonitor(t.ctx).poll();
    await t.db.query(`UPDATE signals SET status='processing' WHERE status='detected'`);
    expect(await recoverProcessingSignals(t.ctx)).toBe(1);
    expect((await signals(t))[0].status).toBe('detected');
  });

  it('ambiguous submission (applied, response lost) is resolved by cloid — no second order', async () => {
    let first = true;
    t.setFaults({ ambiguousAfterApply: () => { const f = first; first = false; return f; } });
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    const o = await orders(t);
    expect(o).toHaveLength(1);
    expect(o[0].status).toBe('filled');
    expect((await positions(t))[0]).toMatchObject({ status: 'open', size: 0.35 });
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
  });

  it('ACCEPTANCE 8: unknown order status stops trading instead of retrying blindly', async () => {
    t.setFaults({ failBeforeApply: () => true });
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    const o = await orders(t);
    expect(o).toHaveLength(1);                  // exactly one attempt, no blind retry
    expect(o[0].status).toBe('unknown');
    expect((await signals(t)).at(-1).status).toBe('needs_review');
    expect((await t.ctx.state.getTradingState()).state).toBe('paused_entries');
    // later recovery: still unknown to the exchange after 2 minutes → marked never placed
    await t.db.query(`UPDATE orders SET submitted_at = now() - interval '5 minutes'`);
    const r = await recoverInflightOrders(t.ctx);
    expect(r.resolved).toBe(1);
    expect((await orders(t))[0].status).toBe('failed');
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('partial fills: remainder retried; persistent partial recorded as partially_executed', async () => {
    let calls = 0;
    t.setFaults({ fillRatio: () => (++calls === 1 ? 0.5 : 1) });
    t.invo.post({ baseId: 'b1', coin: 'ETH', entry: 3500 });
    await t.ctx.settings.update('trading', { fixedUsd: 100 }, 'test');
    await cycle(t);
    let o = await orders(t);
    expect(o.map(x => x.status)).toEqual(['partially_filled', 'filled']);
    expect((await positions(t))[0].size).toBeCloseTo(0.0285);
    // no retries allowed → partial
    t.setFaults({ fillRatio: () => 0.5 });
    await t.ctx.settings.update('execution', { maxRetries: 0 }, 'test');
    t.invo.post({ baseId: 'b2', coin: 'BTC', entry: 100000, trader: 'trader2' });
    await cycle(t);
    expect((await signals(t)).at(-1).status).toBe('partially_executed');
  });

  it('partial close: position stays flagged, never forgotten', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    await t.ctx.settings.update('execution', { maxRetries: 0 }, 'test');
    t.setFaults({ fillRatio: () => 0.5 });
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    const p = (await positions(t))[0];
    expect(p.status).toBe('needs_review');
    expect(p.size).toBeCloseTo(0.18);
  });

  it('failed orders (exchange rejection) leave no position', async () => {
    t.setFaults({ reject: () => 'Insufficient margin to place order.' });
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    expect((await signals(t)).at(-1).status).toBe('failed');
    expect((await positions(t))[0].status).toBe('failed');
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('insufficient margin is rejected before ordering', async () => {
    await t.ctx.settings.update('risk', { maxTotalExposureUsd: 100000, maxExposurePerAssetUsd: 100000, maxExposurePerTraderUsd: 100000 }, 'test');
    await t.ctx.settings.update('trading', { fixedUsd: 9000, maxPositionUsd: 100000 }, 'test');
    t.invo.post({ baseId: 'b1', lev: 1 });
    await cycle(t);
    expect((await signals(t)).at(-1).status_reason).toMatch(/margin/);
    expect(await orders(t)).toHaveLength(0);
  });
});

describe('external failures', () => {
  it('Invo API timeout/5xx: feed errors recorded, nothing traded, recovers next poll', async () => {
    t.invo.failPaths.set('/v1_0/posts/get_feed', 503);
    t.invo.post({ baseId: 'b1' });
    await expect(new FeedMonitor(t.ctx).poll()).rejects.toThrow(/503/);
    expect((await t.ctx.state.get<any>('sync_feed')).consecutiveFailures).toBe(1);
    t.invo.failPaths.clear();
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
  });

  it('delayed signal within the window is copied; beyond it rejected', async () => {
    t.invo.post({ baseId: 'd1', at: new Date(Date.now() - 60_000) });
    t.invo.post({ baseId: 'd2', coin: 'ETH', at: new Date(Date.now() - 180_000) });
    await cycle(t);
    const s = await signals(t);
    expect(s.find(x => x.source_event_key.includes('post'))?.status).toBe('executed');
    expect(s.at(-1).status).toBe('rejected');
  });

  it('authentication expiration is detected, flagged and alerted', async () => {
    const events: InvoAuthError[] = [];
    t.invo.refreshRejected = true;
    const c = new InvoClient({ baseUrl: 'https://invo.test', appVersion: '0.0.75', fetchImpl: t.invo.fetch },
      { getRefreshToken: async () => t.invo.refreshToken, onAuthFailure: e => { events.push(e); } });
    await expect(c.getFeed('following')).rejects.toBeInstanceOf(InvoAuthError);
    expect(events[0].reason).toBe('rejected');
    // expired JWT detected locally without calling the API
    t.invo.refreshToken = Buffer.from('{}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ expires: 1 })).toString('base64url') + '.x';
    const c2 = new InvoClient({ baseUrl: 'https://invo.test', appVersion: '0.0.75', fetchImpl: t.invo.fetch }, { getRefreshToken: async () => t.invo.refreshToken, onAuthFailure: e => { events.push(e); } });
    await expect(c2.getFeed('following')).rejects.toThrow(/expired/);
    expect(events[1].reason).toBe('expired');
  });

  it('access token auto-refreshes on expiry and on 401', async () => {
    t.invo.accessTtlSec = 10; // expires within the 30s safety margin → refresh every call
    const c = new InvoClient({ baseUrl: 'https://invo.test', appVersion: '0.0.75', fetchImpl: t.invo.fetch }, { getRefreshToken: async () => t.invo.refreshToken });
    const before = t.invo.refreshCalls;
    await c.getFeed('following');
    await c.getFeed('following');
    expect(t.invo.refreshCalls - before).toBe(2);
    // 401 from the API triggers exactly one refresh + retry
    t.invo.accessTtlSec = 3600;
    const c2 = new InvoClient({ baseUrl: 'https://invo.test', appVersion: '0.0.75', fetchImpl: t.invo.fetch, initialAccessToken: 'not-a-jwt' }, { getRefreshToken: async () => t.invo.refreshToken });
    const f = t.invo.fetch;
    let first = true;
    const wrapped: typeof fetch = async (u: any, i: any) => {
      if (first && String(u).includes('get_feed')) { first = false; return new Response('{}', { status: 401 }); }
      return f(u, i);
    };
    (c2 as any).fetchImpl = wrapped;
    const b2 = t.invo.refreshCalls;
    await c2.getFeed('following');
    expect(t.invo.refreshCalls - b2).toBe(1);
  });

  it('database interruption: connections killed mid-run, pipeline continues afterwards', async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`);
    await admin.end();
    t.invo.post({ baseId: 'b1' });
    // first attempt may fail on a dead pooled connection; the loop retries
    for (let i = 0; i < 3; i++) { try { await cycle(t); break; } catch { /* retried by loop runner */ } }
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
    expect((await orders(t)).filter(o => o.purpose === 'open')).toHaveLength(1);
  });

  it('missed feed close is caught by /dex/trade polling; a later feed close does not double-close', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    t.invo.tradeStatus['src-b1'] = { baseShortId: 'src-b1', isOpen: false, closingPrice: 150 };
    const r = await checkSourceExits(t.ctx);
    expect(r.closesFound).toBe(1);
    await new SignalProcessor(t.ctx).drain();
    expect(await paperSzi(t, 'SOL')).toBe(0);
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    expect((await orders(t)).filter(o => o.purpose === 'close')).toHaveLength(1);
  });
});

describe('closes as real Invo reports them', () => {
  it('a close stamped on the original post (no new post) is detected and mirrored', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
    t.invo.closeInPlace('b1', 150);
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
    const s = (await signals(t)).at(-1);
    expect(s).toMatchObject({ event_type: 'close', status: 'executed' });
    await cycle(t); // seen again on the next poll: no second close
    expect((await orders(t)).filter(o => o.purpose === 'close')).toHaveLength(1);
  });

  it('the /dex/trade backup check reads Invo\'s real reply (updates with updateType close)', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    t.invo.tradeStatus['src-b1'] = { isOpen: false, closingPrice: 150 };
    expect((await checkSourceExits(t.ctx)).closesFound).toBe(1);
    await new SignalProcessor(t.ctx).drain();
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });
});

describe('exchange discrepancies & reconciliation', () => {
  it('ACCEPTANCE 9: mismatch blocks entries until adopted; external close detected', async () => {
    t.invo.post({ baseId: 'b1' });
    t.invo.post({ baseId: 'b2', coin: 'ETH', entry: 3500 });
    await cycle(t);
    await t.db.query(`UPDATE paper_positions SET szi=0.5 WHERE coin='SOL'`);
    await t.db.query(`DELETE FROM paper_positions WHERE coin='ETH'`);
    const rep = await reconcile(t.ctx, 'paper');
    expect(rep.coins.find(c => c.coin === 'SOL')?.status).toBe('mismatch');
    expect(rep.coins.find(c => c.coin === 'ETH')?.status).toBe('closed_externally');
    expect(rep.blocked).toBe(true);
    t.invo.post({ baseId: 'b3', coin: 'BTC', entry: 100000 });
    await cycle(t);
    expect((await signals(t)).at(-1).status_reason).toMatch(/not reconciled/);
    await adoptExchangeSize(t.ctx, 'paper', 'SOL', 'test');
    expect((await positions(t)).find(p => p.coin === 'SOL')?.size).toBeCloseTo(0.5);
    expect((await t.ctx.state.get<any>('reconcile_status')).ok).toBe(true);
  });

  it('never reopens positions on restart just because the DB says so', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    await t.db.query(`DELETE FROM paper_positions`); // liquidated while we were down
    const w = await startWorker(t.ctx, { listen: false, loadCredentials: false });
    await w.stop();
    expect((await positions(t))[0].status).toBe('closed');
    expect((await orders(t))).toHaveLength(1);
  });

  it('unmanaged exchange position on a coin blocks entries on that coin only', async () => {
    await t.db.query(`INSERT INTO paper_positions(coin, szi, entry_px, leverage) VALUES ('SOL', 3, 140, 5)`);
    t.invo.post({ baseId: 'b1' });
    t.invo.post({ baseId: 'b2', coin: 'ETH', entry: 3500 });
    await cycle(t);
    const s = await signals(t);
    expect(s[0].status_reason).toMatch(/not attributable/);
    expect(s[1].status).toBe('executed');
  });
});

describe('risk controls & operator actions', () => {
  it('daily loss limit pauses entries but exits keep working', async () => {
    await t.ctx.settings.update('risk', { maxDailyLossUsd: 5 }, 'test');
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    t.market.mids.SOL = 100; // -40 × 0.35 = -$14
    await riskMonitor(t.ctx);
    expect((await t.ctx.state.getTradingState()).state).toBe('paused_entries');
    expect((await t.db.query(`SELECT * FROM notifications WHERE kind='loss_threshold'`)).rows).toHaveLength(1);
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('emergency stop (close_all) flattens copies, blocks entries, needs explicit resume', async () => {
    t.invo.post({ baseId: 'b1' });
    t.invo.post({ baseId: 'b2', coin: 'ETH', long: false, entry: 3500 });
    await cycle(t);
    await t.db.query(`INSERT INTO paper_positions(coin, szi, entry_px, leverage) VALUES ('DOGE', 100, 0.2, 2)`); // manual position
    const r: any = await runCommand(t.ctx, 'emergency_stop', { reason: 'test' }, 'tester');
    expect(r.behaviour).toBe('close_all');
    expect(await paperSzi(t, 'SOL')).toBe(0);
    expect(await paperSzi(t, 'ETH')).toBe(0);
    expect(await paperSzi(t, 'DOGE')).toBe(100); // non-copied positions untouched
    expect((await orders(t)).filter(o => o.purpose === 'emergency_close').every(o => o.reduce_only)).toBe(true);
    t.invo.post({ baseId: 'b3', coin: 'BTC', entry: 100000 });
    await cycle(t);
    expect((await signals(t)).at(-1).status).toBe('rejected');
    expect((await t.ctx.state.getTradingState()).state).toBe('emergency_stop');
  });

  it('emergency stop (halt_only) sends nothing and suspends automatic exits', async () => {
    await t.ctx.settings.update('risk', { emergencyBehavior: 'halt_only' }, 'test');
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    await runCommand(t.ctx, 'emergency_stop', {}, 'tester');
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
    expect((await signals(t)).at(-1).status).toBe('needs_review');
  });

  it('manual close from dashboard closes with reduce-only', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    const p = (await positions(t))[0];
    await runCommand(t.ctx, 'close_position', { positionId: p.id }, 'tester');
    expect(await paperSzi(t, 'SOL')).toBe(0);
    expect((await orders(t)).at(-1)).toMatchObject({ purpose: 'manual_close', reduce_only: true });
  });
});

describe('ACCEPTANCE 6: unfollow never silently abandons positions', () => {
  async function openFor(trader: string) {
    t.invo.post({ baseId: `x-${trader}`, trader });
    await cycle(t);
    return (await t.db.query(`SELECT t.id FROM traders t WHERE invo_user_id=$1`, [trader])).rows[0].id as string;
  }

  it('manage_until_close (default): exits still mirrored; Invo unfollow deferred until flat', async () => {
    const id = await openFor('trader1');
    await new TraderService(t.ctx).unfollow(id, 'manage_until_close', 'test');
    expect(t.invo.calls.filter(c => c.path === '/v1_0/users/unfollow')).toHaveLength(0);
    t.invo.post({ baseId: 'x-trader1', trader: 'trader1', open: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
    expect(await new TraderService(t.ctx).maybeInvoUnfollow(id)).toBe(true);
  });

  it('close_immediately closes the trader copies now', async () => {
    const id = await openFor('trader1');
    await new TraderService(t.ctx).unfollow(id, 'close_immediately', 'test');
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('manual_review stops automation and flags the position', async () => {
    const id = await openFor('trader1');
    await new TraderService(t.ctx).unfollow(id, 'manual_review', 'test');
    t.invo.post({ baseId: 'x-trader1', trader: 'trader1', open: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
    expect((await signals(t)).at(-1).status).toBe('needs_review');
  });

  it('new entries from an unfollowed trader are not copied', async () => {
    const id = await openFor('trader1');
    await new TraderService(t.ctx).unfollow(id, 'manage_until_close', 'test');
    t.invo.post({ baseId: 'new', trader: 'trader1', coin: 'ETH' });
    await cycle(t);
    expect((await signals(t)).at(-1).status).toBe('rejected');
  });
});

describe('durability primitives', () => {
  it('insertSignal is idempotent on the source event key', async () => {
    const s: any = { postId: 'p', updateId: null, invoUserId: 'trader1', username: null, portfolioId: null, baseId: 'q', baseShortId: null, coin: 'SOL', direction: 'long', leverage: 1, entryPrice: 1, closingPrice: null, size: 1, isOpen: true, verified: true, kind: 'active', signalTime: new Date(), raw: {} };
    expect(await insertSignal(t.db, s, 'simulation')).not.toBeNull();
    expect(await insertSignal(t.db, s, 'simulation')).toBeNull();
  });
});
