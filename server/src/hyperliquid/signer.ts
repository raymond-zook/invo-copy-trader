import { encode } from '@msgpack/msgpack';
import { ethers } from 'ethers';

/**
 * Minimal, auditable Hyperliquid L1-action signer (replaces the `hyperliquid` npm
 * SDK for signing). Reason: the SDK silently submits a `setReferrer` action with the
 * SDK author's referral code on first use (see docs/AUDIT.md D3).
 *
 * Algorithm (identical to the official Python SDK `sign_l1_action`):
 *   hash = keccak256( msgpack(action) ‖ nonce:u64be ‖ (0x00 | 0x01‖vaultAddress) )
 *   sign EIP-712 { Agent: { source: "a"|"b", connectionId: hash } }
 *   domain { name:"Exchange", version:"1", chainId:1337, verifyingContract:0x0 }
 * Byte-for-byte equivalence with the SDK is asserted in test/unit/hl-signer.test.ts.
 */
export const EXCHANGE_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: '0x0000000000000000000000000000000000000000',
} as const;

const AGENT_TYPES = { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] };

export interface Signature { r: string; s: string; v: number }

export function actionHash(action: unknown, vaultAddress: string | null, nonce: number): string {
  const packed = encode(action);
  const extra = vaultAddress === null ? 9 : 29;
  const buf = new Uint8Array(packed.length + extra);
  buf.set(packed);
  const view = new DataView(buf.buffer);
  view.setBigUint64(packed.length, BigInt(nonce), false);
  if (vaultAddress === null) {
    view.setUint8(packed.length + 8, 0);
  } else {
    view.setUint8(packed.length + 8, 1);
    buf.set(ethers.getBytes(vaultAddress), packed.length + 9);
  }
  return ethers.keccak256(buf);
}

export function phantomAgent(hash: string, isMainnet: boolean) {
  return { source: isMainnet ? 'a' : 'b', connectionId: hash };
}

export async function signL1Action(
  wallet: ethers.Wallet, action: unknown, vaultAddress: string | null, nonce: number, isMainnet: boolean,
): Promise<Signature> {
  const hash = actionHash(action, vaultAddress, nonce);
  const sig = await wallet.signTypedData(EXCHANGE_DOMAIN, AGENT_TYPES, phantomAgent(hash, isMainnet));
  const { r, s, v } = ethers.Signature.from(sig);
  return { r, s, v };
}

/** Recover the signer address — used by tests and by the startup self-check. */
export function recoverL1Signer(action: unknown, vaultAddress: string | null, nonce: number, isMainnet: boolean, sig: Signature): string {
  const hash = actionHash(action, vaultAddress, nonce);
  const digest = ethers.TypedDataEncoder.hash(EXCHANGE_DOMAIN, AGENT_TYPES, phantomAgent(hash, isMainnet));
  return ethers.recoverAddress(digest, sig);
}

// ── wire types (key ORDER matters for msgpack → hash) ──

export interface OrderWire {
  a: number;          // asset index
  b: boolean;         // is buy
  p: string;          // limit price
  s: string;          // size
  r: boolean;         // reduce only
  t: { limit: { tif: 'Ioc' | 'Gtc' | 'Alo' } };
  c?: string;         // cloid (0x + 32 hex)
}

export function orderWire(o: { asset: number; isBuy: boolean; px: string; sz: string; reduceOnly: boolean; tif: 'Ioc' | 'Gtc' | 'Alo'; cloid?: string }): OrderWire {
  const w: OrderWire = { a: o.asset, b: o.isBuy, p: stripZeros(o.px), s: stripZeros(o.sz), r: o.reduceOnly, t: { limit: { tif: o.tif } } };
  if (o.cloid !== undefined) w.c = o.cloid;
  return w;
}

export function orderAction(orders: OrderWire[], builder?: { address: string; feeTenthsBps: number }) {
  const action: Record<string, unknown> = { type: 'order', orders, grouping: 'na' };
  if (builder && builder.address) action.builder = { b: builder.address.toLowerCase(), f: builder.feeTenthsBps };
  return action;
}

export function stripZeros(s: string): string {
  if (!s.includes('.')) return s;
  const t = s.replace(/\.?0+$/, '');
  return t === '-0' ? '0' : t;
}

export function isValidCloid(c: string): boolean {
  return /^0x[0-9a-f]{32}$/.test(c);
}
