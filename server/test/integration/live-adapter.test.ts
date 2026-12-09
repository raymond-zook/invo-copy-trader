import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HyperliquidLive, parseOrderResponse } from '../../src/hyperliquid/client.js';
import { FakeHyperliquid } from '../helpers/fake-hl.js';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, positions } from '../helpers/flow.js';
import { newCloid } from '../../src/execution/executor.js';
import { livePreflight } from '../../src/worker/bootstrap.js';

const KEY = '0x' + '22'.repeat(32);
const WALLET = '0x' + '33'.repeat(20);

describe('Hyperliquid live adapter (against signature-verifying fake)', () => {
  let hl: FakeHyperliquid; let restore: () => void; let ex: HyperliquidLive;
  beforeEach(() => {
    hl = new FakeHyperliquid(KEY); restore = hl.install();
    ex = new HyperliquidLive({ network: 'mainnet', agentKey: KEY, walletAddress: WALLET, builder: { address: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', feeTenthsBps: 35 } });
  });
  afterEach(() => restore());

  it('market metadata, asset ids and precision come from /info meta', async () => {
    const a = await ex.getAsset('SOL');
    expect(a).toMatchObject({ index: 2, szDecimals: 2, maxLeverage: 20 });
    await expect(ex.getAsset('NOPE')).rejects.toThrow(/Unknown/);
  });

  it('places a signed order (builder attached), reports fill, queries by cloid and fills', async () => {
    const cloid = newCloid();
    const r = await ex.placeOrder({ coin: 'SOL', isBuy: true, size: '0.35', limitPx: '141.4', reduceOnly: false, tif: 'Ioc', cloid });
    expect(r.outcome).toBe('filled');
    expect(hl.received[0].action.builder).toEqual({ b: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', f: 35 });
    const st = await ex.queryOrderByCloid(cloid);
    expect(st).toMatchObject({ found: true, state: 'filled', filledSize: 0.35 });
    expect(st.avgPx).toBe(140);
    const acct = await ex.getAccount();
    expect(acct.positions[0]).toMatchObject({ coin: 'SOL', szi: 0.35, leverageType: 'isolated' });
  });

  it('REDUCE-ONLY close is accepted by signature verification and cannot reverse', async () => {
    await ex.placeOrder({ coin: 'SOL', isBuy: true, size: '0.35', limitPx: '141.4', reduceOnly: false, tif: 'Ioc', cloid: newCloid() });
    const over = await ex.placeOrder({ coin: 'SOL', isBuy: false, size: '1', limitPx: '138.6', reduceOnly: true, tif: 'Ioc', cloid: newCloid() });
    expect(over.outcome).toBe('rejected');
    expect(over.error).toMatch(/Reduce only/);
    const ok = await ex.placeOrder({ coin: 'SOL', isBuy: false, size: '0.35', limitPx: '138.6', reduceOnly: true, tif: 'Ioc', cloid: newCloid() });
    expect(ok.outcome).toBe('filled');
    expect((await ex.getAccount()).positions).toHaveLength(0);
    expect(hl.received.at(-1).action.orders[0].r).toBe(true);
  });

  it('a wrong key is rejected exactly like HL does (signature recovers to another address)', async () => {
    const bad = new HyperliquidLive({ network: 'mainnet', agentKey: '0x' + '44'.repeat(32), walletAddress: WALLET });
    const r = await bad.placeOrder({ coin: 'SOL', isBuy: true, size: '0.1', limitPx: '141', reduceOnly: false, tif: 'Ioc', cloid: newCloid() });
    expect(r.outcome).toBe('rejected');
    expect(r.error).toMatch(/does not exist/);
  });

  it('network drop after the exchange applied the order → outcome unknown (ambiguous), never assumed', async () => {
    hl.dropResponseOnce = true;
    const cloid = newCloid();
    const r = await ex.placeOrder({ coin: 'SOL', isBuy: true, size: '0.1', limitPx: '141', reduceOnly: false, tif: 'Ioc', cloid });
    expect(r.outcome).toBe('unknown');
    expect(r.ambiguous).toBe(true);
    expect((await ex.queryOrderByCloid(cloid)).state).toBe('filled'); // resolvable
  });

  it('leverage update is signed and validated against asset max', async () => {
    await ex.setLeverage('SOL', 5, true);
    expect(hl.leverage.get('SOL')).toBe(5);
    expect(hl.received.at(-1).action).toEqual({ type: 'updateLeverage', asset: 2, isCross: false, leverage: 5 });
    await expect(ex.setLeverage('SOL', 50, true)).rejects.toThrow(/invalid/);
  });

  it('order response parsing covers every status shape', () => {
    expect(parseOrderResponse({ status: 'ok', response: { data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '10', oid: 1 } }] } } }, 1).outcome).toBe('partially_filled');
    expect(parseOrderResponse({ status: 'ok', response: { data: { statuses: [{ resting: { oid: 1 } }] } } }, 1).outcome).toBe('resting');
    expect(parseOrderResponse({ status: 'ok', response: { data: { statuses: [{ error: 'x' }] } } }, 1).outcome).toBe('rejected');
    expect(parseOrderResponse({ status: 'err', response: 'bad' }, 1).outcome).toBe('rejected');
    expect(parseOrderResponse({ status: 'ok', response: {} }, 1).outcome).toBe('unknown');
  });
});

describe('LIVE-mode pipeline end to end (fake HL + fake Invo)', () => {
  let t: TestEnv; let hl: FakeHyperliquid; let restore: () => void;
  beforeEach(async () => {
    t = await makeTestEnv();
    hl = new FakeHyperliquid(KEY); restore = hl.install();
    t.ctx.exchanges.live = new HyperliquidLive({ network: 'mainnet', agentKey: KEY, walletAddress: WALLET, builder: { address: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', feeTenthsBps: 35 } });
    await follow(t);
    await setupTrading(t, { trading: { mode: 'live', liveConfirmed: true } });
    await baseline(t);
  });
  afterEach(async () => { restore(); await t.close(); });

  const invoCalls = (prefix: string) => t.invo.calls.filter(c => c.path === prefix);
  const reports = async () => (await t.db.query(`SELECT kind, endpoint, ok, http_status, client_tx_id FROM invo_reports ORDER BY id`)).rows;

  it('opens with real mimicMeta and the exact signed HL order on Invo, closes reduce-only, records the close', async () => {
    t.invo.post({ baseId: 'base-123', lev: 5 });
    await cycle(t);
    const [p] = await positions(t);
    expect(p).toMatchObject({ mode: 'live', status: 'open', invo_record_status: 'recorded', invo_position_record_id: 'rec1', invo_base_short_id: null });
    const create = invoCalls('/dex/position/create')[0].body;
    expect(create.mimicMeta).toEqual({ portfolioId: 'pf-trader1', creatorInvoUserId: 'trader1', initialSourcePaperUpdateId: 'upd-post1', sourcePaperTradeBaseId: 'base-123', sourcePaperTradeBaseShortId: 'src-base-123' });
    expect(create.entry).toEqual({ side: 'long', marginMode: 'isolated', leverage: 5 });
    // hlOrder / nonceMs are exactly what was signed and sent to Hyperliquid (as Invo's app sends them)
    const sentOpen = hl.received.filter(r => r.action.type === 'order')[0];
    expect(create.submission.hlOrder).toEqual(sentOpen.action);
    expect(create.submission.hlOrder.builder).toEqual({ b: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', f: 35 });
    expect(create.submission.nonceMs).toBe(sentOpen.nonce);
    expect(create.submission.hlResponse.status).toBe('ok');
    expect(hl.leverage.get('SOL')).toBe(5);

    t.invo.post({ baseId: 'base-123', open: false });
    await cycle(t);
    expect(hl.positions.size).toBe(0);
    const closeOrder = hl.received.filter(r => r.action.type === 'order').at(-1).action.orders[0];
    expect(closeOrder).toMatchObject({ b: false, r: true });
    const close = invoCalls('/dex/position/close')[0].body;
    expect(close.baseShortId).toBeUndefined(); // optional in Invo's app; never the trader's
    expect(close.submission.hlOrder.orders[0]).toMatchObject({ b: false, r: true });
    expect((await reports()).map(r => [r.kind, r.endpoint, r.ok])).toEqual([['open', '/dex/position/create', true], ['close', '/dex/position/close', true]]);
  });

  it('increases and reductions are reported as mimics of the trader\'s updates (/dex/mimic/copy)', async () => {
    t.invo.post({ baseId: 'base-123', size: 1 });
    await cycle(t);
    const sz0 = [...hl.positions.values()][0].szi;
    t.invo.post({ baseId: 'base-123', size: 2 });
    await cycle(t);
    t.invo.post({ baseId: 'base-123', size: 1 });
    await cycle(t);
    const [inc, red] = invoCalls('/dex/mimic/copy').map(c => c.body);
    expect(inc.copy).toEqual({ investmentId: 'upd-post2', investmentBaseShortId: 'src-base-123', updateType: 'increase' });
    expect(inc.update).toMatchObject({ coin: 'SOL', summary: { qtyBefore: String(sz0), intendedLeverage: 5 } });
    expect(inc.update.baseShortId).toBeUndefined();
    expect(inc.update.submissions).toHaveLength(1);
    expect(inc.update.submissions[0]).toMatchObject({ kind: 'size_increase', hlOrder: { type: 'order' } });
    expect(Number(inc.update.summary.qtyAfter)).toBeGreaterThan(Number(inc.update.summary.qtyBefore));
    expect(red.copy).toEqual({ investmentId: 'upd-post3', investmentBaseShortId: 'src-base-123', updateType: 'decrease' });
    expect(red.update.submissions[0]).toMatchObject({ kind: 'size_reduce', hlOrder: { orders: [{ r: true }] } });
    expect(Number(red.update.summary.qtyAfter)).toBeLessThan(Number(red.update.summary.qtyBefore));
    expect(invoCalls('/dex/position/update')).toHaveLength(0);
    expect((await reports()).map(r => [r.kind, r.endpoint, r.ok])).toEqual([
      ['open', '/dex/position/create', true], ['increase', '/dex/mimic/copy', true], ['reduce', '/dex/mimic/copy', true]]);
  });

  it('if Invo rejects the mimic report (4xx) the same change is sent as a plain update, same clientTxId', async () => {
    t.invo.post({ baseId: 'base-123', size: 1 });
    await cycle(t);
    t.invo.failPaths.set('/dex/mimic/copy', 400);
    t.invo.post({ baseId: 'base-123', size: 2 });
    await cycle(t);
    const mimic = invoCalls('/dex/mimic/copy')[0].body;
    const upd = invoCalls('/dex/position/update')[0].body;
    expect(upd).toEqual(mimic.update);
    const r = await reports();
    expect(r.map(x => [x.kind, x.endpoint, x.ok, x.http_status])).toEqual([
      ['open', '/dex/position/create', true, null], ['increase', '/dex/mimic/copy', false, 400], ['increase', '/dex/position/update', true, null]]);
    expect(r[1].client_tx_id).toBe(r[2].client_tx_id);
  });

  it('an unclear Invo failure (5xx) is not resent another way, and never affects the trade', async () => {
    t.invo.post({ baseId: 'base-123', size: 1 });
    await cycle(t);
    const before = (await positions(t))[0].size;
    t.invo.failPaths.set('/dex/mimic/copy', 502);
    t.invo.post({ baseId: 'base-123', size: 2 });
    await cycle(t);
    expect((await positions(t))[0].size).toBeGreaterThan(before); // the increase itself went through
    expect(invoCalls('/dex/position/update')).toHaveLength(0);
    expect((await reports()).at(-1)).toMatchObject({ kind: 'increase', endpoint: '/dex/mimic/copy', ok: false, http_status: 502 });
    const ev = (await t.db.query(`SELECT message FROM system_events WHERE kind='invo_record_failed'`)).rows;
    expect(ev[0].message).toMatch(/outcome unclear, not resent/);
  });

  it('when Invo never recorded the open, later changes and the close are not reported (nothing to attach to)', async () => {
    t.invo.failPaths.set('/dex/position/create', 500);
    t.invo.post({ baseId: 'base-123', size: 1 });
    await cycle(t);
    expect((await positions(t))[0]).toMatchObject({ status: 'open', invo_record_status: 'failed' });
    t.invo.failPaths.delete('/dex/position/create');
    t.invo.post({ baseId: 'base-123', size: 2 });
    await cycle(t);
    t.invo.post({ baseId: 'base-123', open: false });
    await cycle(t);
    expect(hl.positions.size).toBe(0); // trading unaffected
    expect(t.invo.calls.filter(c => /^\/dex\/(position\/(update|close)|mimic)/.test(c.path))).toHaveLength(0);
  });

  it('with "Record copied positions on Invo" off, nothing is reported', async () => {
    await t.ctx.settings.update('execution', { invoRecordPositions: false }, 'test');
    t.invo.post({ baseId: 'base-123', size: 1 });
    await cycle(t);
    t.invo.post({ baseId: 'base-123', size: 2 });
    await cycle(t);
    t.invo.post({ baseId: 'base-123', open: false });
    await cycle(t);
    expect(hl.positions.size).toBe(0);
    expect(t.invo.calls.filter(c => /^\/dex\/(position|mimic)/.test(c.path))).toHaveLength(0);
    // ...and no order carries Invo's builder fee
    const sent = hl.received.filter(r => r.action.type === 'order');
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(sent.every(r => !('builder' in r.action))).toBe(true);
  });

  it('turning reporting back on puts Invo\'s builder fee back on the next order', async () => {
    await t.ctx.settings.update('execution', { invoRecordPositions: false }, 'test');
    t.invo.post({ baseId: 'base-123', size: 1 });
    await cycle(t);
    await t.ctx.settings.update('execution', { invoRecordPositions: true }, 'test');
    t.invo.post({ baseId: 'base-123', open: false });
    await cycle(t);
    const [open, close] = hl.received.filter(r => r.action.type === 'order');
    expect('builder' in open.action).toBe(false);
    expect(close.action.builder).toEqual({ b: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', f: 35 });
  });

  it('live preflight verifies builder-fee approval', async () => {
    hl.maxBuilderFee = 0;
    const pf = await livePreflight(t.ctx);
    expect(pf.ok).toBe(false);
    expect(pf.checks.find(c => c.name === 'builder_fee_approved')?.ok).toBe(false);
  });

  it('live preflight does not require builder-fee approval when reporting to Invo is off', async () => {
    hl.maxBuilderFee = 0;
    await t.ctx.settings.update('execution', { invoRecordPositions: false }, 'test');
    const c = (await livePreflight(t.ctx)).checks.find(x => x.name === 'builder_fee_approved')!;
    expect(c.ok).toBe(true);
    expect(c.detail).toMatch(/not needed/);
  });

  it('live trading without explicit confirmation never sends orders', async () => {
    await t.ctx.settings.update('trading', { mode: 'paper', liveConfirmed: false }, 'test');
    await t.db.query(`UPDATE settings SET value = value || '{"mode":"live"}' WHERE key='trading'`); // tampered row
    t.invo.post({ baseId: 'q' });
    await cycle(t);
    expect(hl.received.filter(r => r.action.type === 'order')).toHaveLength(0);
  });
});
