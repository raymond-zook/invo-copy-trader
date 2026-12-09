import { ethers } from 'ethers';
import { recoverL1Signer } from '../../src/hyperliquid/signer.js';
import { META } from './harness.js';

/**
 * Fake Hyperliquid /info + /exchange. Verifies every signature recovers to the authorised
 * agent (exactly what HL does — a wrong hash yields a different signer) and enforces reduce-only.
 */
export class FakeHyperliquid {
  agent: string;
  positions = new Map<string, { szi: number; entryPx: number; lev: number }>();
  leverage = new Map<string, number>();
  orders = new Map<string, any>(); // cloid → status
  fills: any[] = [];
  mids: Record<string, number> = { BTC: 100000, ETH: 3500, SOL: 140, DOGE: 0.2 };
  equity = 1000;
  received: any[] = [];
  dropResponseOnce = false;
  maxBuilderFee = 35;
  private oid = 1000;
  private realFetch = globalThis.fetch;

  constructor(agentKey: string, readonly mainnet = true) { this.agent = new ethers.Wallet(agentKey).address; }

  install() {
    const self = this;
    globalThis.fetch = (async (url: any, init?: any) => {
      const u = String(url);
      if (!u.includes('hyperliquid')) return self.realFetch(url, init);
      const body = JSON.parse(init.body);
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
      if (u.endsWith('/info')) return json(self.info(body));
      self.received.push(body);
      const signer = recoverL1Signer(body.action, body.vaultAddress ?? null, body.nonce, self.mainnet, body.signature);
      if (signer !== self.agent) return json({ status: 'err', response: `User or API Wallet ${signer} does not exist.` });
      const r = self.exchange(body.action);
      if (self.dropResponseOnce) { self.dropResponseOnce = false; throw new TypeError('fetch failed (simulated network drop after apply)'); }
      return json(r);
    }) as typeof fetch;
    return () => { globalThis.fetch = self.realFetch; };
  }

  info(b: any): any {
    switch (b.type) {
      case 'meta': return { universe: META.map(m => ({ name: m.name, szDecimals: m.szDecimals, maxLeverage: m.maxLeverage })) };
      case 'allMids': return Object.fromEntries(Object.entries(this.mids).map(([k, v]) => [k, String(v)]));
      case 'clearinghouseState': {
        const aps = [...this.positions.entries()].map(([coin, p]) => ({ type: 'oneWay', position: { coin, szi: String(p.szi), entryPx: String(p.entryPx), leverage: { type: 'isolated', value: p.lev }, unrealizedPnl: String(p.szi * (this.mids[coin] - p.entryPx)), liquidationPx: null, marginUsed: String(Math.abs(p.szi) * p.entryPx / p.lev), positionValue: String(Math.abs(p.szi) * this.mids[coin]) } }));
        return { marginSummary: { accountValue: String(this.equity), totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: String(this.equity), assetPositions: aps };
      }
      case 'orderStatus': {
        const o = this.orders.get(b.oid);
        return o ? { status: 'order', order: { order: { oid: o.oid, origSz: o.origSz, sz: o.remaining, cloid: b.oid }, status: o.status } } : { status: 'unknownOid' };
      }
      case 'userFillsByTime': return this.fills;
      case 'maxBuilderFee': return this.maxBuilderFee;
      default: return null;
    }
  }

  exchange(a: any): any {
    if (a.type === 'updateLeverage') { this.leverage.set(META[a.asset].name, a.leverage); return { status: 'ok', response: { type: 'default' } }; }
    if (a.type === 'cancelByCloid') return { status: 'ok', response: { type: 'cancel', data: { statuses: ['success'] } } };
    if (a.type !== 'order') return { status: 'err', response: 'unsupported' };
    const o = a.orders[0];
    const coin = META[o.a].name;
    const sz = Number(o.s);
    const side = o.b ? 1 : -1;
    const cur = this.positions.get(coin);
    const szi = cur?.szi ?? 0;
    if (o.r && (szi === 0 || Math.sign(szi) === side || sz > Math.abs(szi) + 1e-12)) {
      return { status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Reduce only order would increase position.' }] } } };
    }
    const px = this.mids[coin];
    const oid = ++this.oid;
    const next = szi + side * sz;
    if (Math.abs(next) < 1e-12) this.positions.delete(coin);
    else this.positions.set(coin, { szi: next, entryPx: cur && Math.sign(szi) === side ? (Math.abs(szi) * cur.entryPx + sz * px) / Math.abs(next) : px, lev: this.leverage.get(coin) ?? 1 });
    this.orders.set(o.c, { oid, origSz: o.s, remaining: '0', status: 'filled' });
    this.fills.push({ coin, side: o.b ? 'B' : 'A', sz: o.s, px: String(px), fee: String(sz * px * 0.00045), closedPnl: '0', oid, tid: oid * 10, time: Date.now() });
    return { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: o.s, avgPx: String(px), oid } }] } } };
  }
}
