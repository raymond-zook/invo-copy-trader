import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
// Import the SDK's own signing primitives to prove byte-for-byte equivalence.
import { signL1Action as sdkSign, orderToWire as sdkOrderToWire, orderWireToAction as sdkOrderWireToAction } from 'hyperliquid';
import { actionHash, orderAction, orderWire, recoverL1Signer, signL1Action } from '../../src/hyperliquid/signer.js';

const KEY = '0x' + '11'.repeat(32);
const wallet = new ethers.Wallet(KEY);
const BUILDER = { address: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', feeTenthsBps: 35 };

function sdkAction(o: { asset: number; isBuy: boolean; px: string; sz: string; reduceOnly: boolean; cloid?: string }) {
  const wire = sdkOrderToWire({
    coin: 'X', is_buy: o.isBuy, sz: o.sz, limit_px: o.px, order_type: { limit: { tif: 'Ioc' } }, reduce_only: o.reduceOnly,
    ...(o.cloid ? { cloid: o.cloid } : {}),
  } as any, o.asset);
  return sdkOrderWireToAction([wire], 'na', { address: BUILDER.address, fee: BUILDER.feeTenthsBps } as any);
}

describe('Hyperliquid signer', () => {
  const cases = [
    { asset: 5, isBuy: false, px: '142.31', sz: '0.14', reduceOnly: true },          // close a long (reduce-only)
    { asset: 0, isBuy: true, px: '97000', sz: '0.00123', reduceOnly: true },         // close a short
    { asset: 1, isBuy: true, px: '3501.5', sz: '0.0123', reduceOnly: false },        // open
    { asset: 5, isBuy: false, px: '142.31', sz: '0.14', reduceOnly: true, cloid: '0x' + 'ab'.repeat(16) },
  ];

  for (const [i, c] of cases.entries()) {
    it(`case ${i}: action bytes identical to SDK (reduceOnly=${c.reduceOnly})`, async () => {
      const ours = orderAction([orderWire({ ...c, tif: 'Ioc' })], BUILDER);
      const theirs = sdkAction(c);
      expect(JSON.stringify(ours)).toBe(JSON.stringify(theirs));
      const nonce = 1_700_000_000_000 + i;
      expect(actionHash(ours, null, nonce)).toBe(actionHash(theirs, null, nonce));
      for (const mainnet of [true, false]) {
        const a = await signL1Action(wallet, ours, null, nonce, mainnet);
        const b = await sdkSign(wallet as any, theirs, null, nonce, mainnet);
        expect(a.r).toBe(b.r);
        expect(a.s).toBe(b.s);
        expect(a.v).toBe(b.v);
        // and the signature recovers to the agent address — the property HL verifies
        expect(recoverL1Signer(ours, null, nonce, mainnet, a)).toBe(wallet.address);
      }
    });
  }

  it('reduce_only=true changes the hash (it is signed, not ignored) and still recovers the signer', async () => {
    const base = { asset: 5, isBuy: false, px: '142.31', sz: '0.14', tif: 'Ioc' as const };
    const t = orderAction([orderWire({ ...base, reduceOnly: true })]);
    const f = orderAction([orderWire({ ...base, reduceOnly: false })]);
    expect(actionHash(t, null, 1)).not.toBe(actionHash(f, null, 1));
    const sig = await signL1Action(wallet, t, null, 1, true);
    expect(recoverL1Signer(t, null, 1, true, sig)).toBe(wallet.address);
  });

  it('wire key order is a,b,p,s,r,t(,c) — required for the msgpack hash', () => {
    const w = orderWire({ asset: 1, isBuy: true, px: '1.0', sz: '2.50', reduceOnly: true, tif: 'Ioc', cloid: '0x' + '00'.repeat(16) });
    expect(Object.keys(w)).toEqual(['a', 'b', 'p', 's', 'r', 't', 'c']);
    expect(w.p).toBe('1');
    expect(w.s).toBe('2.5');
  });
});
