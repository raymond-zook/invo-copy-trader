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

  it('opens with real mimicMeta on Invo, closes reduce-only, records close with OUR baseShortId', async () => {
    t.invo.post({ baseId: 'base-123', lev: 5 });
    await cycle(t);
    const [p] = await positions(t);
    expect(p).toMatchObject({ mode: 'live', status: 'open', invo_record_status: 'recorded', invo_base_short_id: 'our1' });
    const create = t.invo.calls.find(c => c.path === '/dex/position/create')!.body;
    expect(create.mimicMeta).toEqual({ portfolioId: 'pf-trader1', creatorInvoUserId: 'trader1', initialSourcePaperUpdateId: 'upd-post1', sourcePaperTradeBaseId: 'base-123' });
    expect(create.entry).toMatchObject({ side: 'long', marginMode: 'isolated', leverage: 5 });
    expect(hl.leverage.get('SOL')).toBe(5);

    t.invo.post({ baseId: 'base-123', open: false });
    await cycle(t);
    expect(hl.positions.size).toBe(0);
    const closeOrder = hl.received.filter(r => r.action.type === 'order').at(-1).action.orders[0];
    expect(closeOrder).toMatchObject({ b: false, r: true });
    const close = t.invo.calls.find(c => c.path === '/dex/position/close')!.body;
    expect(close.baseShortId).toBe('our1'); // ours, never the trader's
  });

  it('live preflight verifies builder-fee approval', async () => {
    hl.maxBuilderFee = 0;
    const pf = await livePreflight(t.ctx);
    expect(pf.ok).toBe(false);
    expect(pf.checks.find(c => c.name === 'builder_fee_approved')?.ok).toBe(false);
  });

  it('live trading without explicit confirmation never sends orders', async () => {
    await t.ctx.settings.update('trading', { mode: 'paper', liveConfirmed: false }, 'test');
    await t.db.query(`UPDATE settings SET value = value || '{"mode":"live"}' WHERE key='trading'`); // tampered row
    t.invo.post({ baseId: 'q' });
    await cycle(t);
    expect(hl.received.filter(r => r.action.type === 'order')).toHaveLength(0);
  });
});
