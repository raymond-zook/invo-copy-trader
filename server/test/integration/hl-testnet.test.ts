import { describe, expect, it } from 'vitest';
import { HlInfo, HL_URLS, HyperliquidLive } from '../../src/hyperliquid/client.js';
import { newCloid } from '../../src/execution/executor.js';
import { formatPrice, isValidPrice } from '../../src/hyperliquid/precision.js';

/**
 * Real network tests against Hyperliquid TESTNET public endpoints (no funds, no keys).
 * Order placement on testnet runs only when HL_TESTNET_AGENT_KEY + HL_TESTNET_WALLET are set.
 */
const info = new HlInfo(HL_URLS.testnet, 15000);
const run = process.env.SKIP_NETWORK_TESTS ? describe.skip : describe;

run('Hyperliquid testnet (public info API, real network)', () => {
  it('meta: asset ids, szDecimals, max leverage', async () => {
    const meta = await info.meta(true);
    expect(meta.length).toBeGreaterThan(10);
    const btc = meta.find(m => m.name === 'BTC')!;
    expect(btc.szDecimals).toBeGreaterThanOrEqual(0);
    expect(btc.maxLeverage).toBeGreaterThan(1);
  });
  it('allMids and price formatting yields valid ticks for live prices', async () => {
    const [mids, meta] = await Promise.all([info.allMids(), info.meta()]);
    let checked = 0;
    for (const a of meta.slice(0, 40)) {
      const m = mids[a.name];
      if (!m) continue;
      expect(isValidPrice(formatPrice(m * 1.01, a.szDecimals, 'down'), a.szDecimals)).toBe(true);
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });
  it('clearinghouseState shape for an empty account', async () => {
    const s = await info.clearinghouseState('0x0000000000000000000000000000000000000001');
    expect(s.positions).toEqual([]);
    expect(typeof s.equity).toBe('number');
  });
  it('orderStatus for an unknown cloid → not found (used by safe recovery)', async () => {
    const s = await info.orderStatusByCloid('0x0000000000000000000000000000000000000001', newCloid());
    expect(s.found).toBe(false);
  });
  it('maxBuilderFee query works', async () => {
    const v = await info.maxBuilderFee('0x0000000000000000000000000000000000000001', '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81');
    expect(v).toBe(0);
  });
});

const key = process.env.HL_TESTNET_AGENT_KEY, wallet = process.env.HL_TESTNET_WALLET;
(key && wallet ? describe : describe.skip)('Hyperliquid testnet ORDERS (requires HL_TESTNET_AGENT_KEY + HL_TESTNET_WALLET)', () => {
  it('open then reduce-only close round trip', async () => {
    const ex = new HyperliquidLive({ network: 'testnet', agentKey: key!, walletAddress: wallet! });
    const a = await ex.getAsset('ETH');
    const mid = (await ex.getMids()).ETH;
    await ex.setLeverage('ETH', 2, true);
    const sz = (Math.ceil((12 / mid) * 10 ** a.szDecimals) / 10 ** a.szDecimals).toString();
    const o = await ex.placeOrder({ coin: 'ETH', isBuy: true, size: sz, limitPx: formatPrice(mid * 1.02, a.szDecimals, 'down'), reduceOnly: false, tif: 'Ioc', cloid: newCloid() });
    expect(['filled', 'partially_filled']).toContain(o.outcome);
    const c = await ex.placeOrder({ coin: 'ETH', isBuy: false, size: String(o.filledSize), limitPx: formatPrice(mid * 0.98, a.szDecimals, 'up'), reduceOnly: true, tif: 'Ioc', cloid: newCloid() });
    expect(c.outcome).toBe('filled');
  });
});
