import { ethers } from 'ethers';
import { errMsg, num, sleep } from '../lib/util.js';
import { logger } from '../lib/logger.js';
import type {
  AccountState, AssetMeta, ExchangeAdapter, ExchangePosition, Fill, OrderRequest, OrderResult, OrderStatus,
} from '../exchange/types.js';
import { orderAction, orderWire, signL1Action } from './signer.js';

export const HL_URLS = {
  mainnet: 'https://api.hyperliquid.xyz',
  testnet: 'https://api.hyperliquid-testnet.xyz',
} as const;

export class HlApiError extends Error {
  constructor(message: string, readonly status?: number, readonly body?: unknown) { super(message); }
}

/** Read-only HL info API. Public; needs no key. */
export class HlInfo {
  private metaCache: { at: number; assets: AssetMeta[] } | null = null;
  constructor(readonly baseUrl: string, private timeoutMs = 10_000) {}

  async post<T = any>(body: unknown): Promise<T> {
    const resp = await fetch(`${this.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await resp.text();
    if (!resp.ok) throw new HlApiError(`HL info ${resp.status}: ${text.slice(0, 300)}`, resp.status, text);
    try { return JSON.parse(text) as T; } catch { throw new HlApiError(`HL info returned non-JSON: ${text.slice(0, 200)}`); }
  }

  async meta(force = false): Promise<AssetMeta[]> {
    if (!force && this.metaCache && Date.now() - this.metaCache.at < 10 * 60_000) return this.metaCache.assets;
    const data = await this.post<{ universe: any[] }>({ type: 'meta' });
    if (!data || !Array.isArray(data.universe)) throw new HlApiError('HL meta: unexpected response shape');
    const assets: AssetMeta[] = data.universe.map((u, index) => ({
      name: String(u.name),
      index,
      szDecimals: Number(u.szDecimals),
      maxLeverage: Number(u.maxLeverage),
      onlyIsolated: Boolean(u.onlyIsolated),
      isDelisted: Boolean(u.isDelisted),
    }));
    this.metaCache = { at: Date.now(), assets };
    return assets;
  }

  async allMids(): Promise<Record<string, number>> {
    const data = await this.post<Record<string, string>>({ type: 'allMids' });
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(data ?? {})) { const x = num(v); if (x !== null) out[k] = x; }
    return out;
  }

  async clearinghouseState(user: string): Promise<AccountState> {
    const d = await this.post<any>({ type: 'clearinghouseState', user });
    if (!d || !d.marginSummary) throw new HlApiError('HL clearinghouseState: unexpected response shape', undefined, d);
    const positions: ExchangePosition[] = (d.assetPositions ?? [])
      .map((ap: any) => ap.position)
      .filter((p: any) => p && num(p.szi) !== 0)
      .map((p: any) => ({
        coin: String(p.coin),
        szi: num(p.szi) ?? 0,
        entryPx: num(p.entryPx),
        leverage: num(p.leverage?.value),
        leverageType: p.leverage?.type === 'cross' ? 'cross' : p.leverage?.type === 'isolated' ? 'isolated' : null,
        unrealizedPnl: num(p.unrealizedPnl) ?? 0,
        liquidationPx: num(p.liquidationPx),
        marginUsed: num(p.marginUsed) ?? 0,
        positionValue: num(p.positionValue) ?? 0,
      }));
    return {
      equity: num(d.marginSummary.accountValue) ?? 0,
      available: num(d.withdrawable) ?? 0,
      marginUsed: num(d.marginSummary.totalMarginUsed) ?? 0,
      totalNotional: num(d.marginSummary.totalNtlPos) ?? 0,
      positions,
      fetchedAt: new Date(),
    };
  }

  async orderStatusByCloid(user: string, cloid: string): Promise<OrderStatus> {
    const d = await this.post<any>({ type: 'orderStatus', user, oid: cloid });
    if (!d || d.status !== 'order' || !d.order) {
      return { found: false, state: 'not_found', origSize: null, filledSize: 0, avgPx: null, oid: null, raw: d };
    }
    const o = d.order.order ?? {};
    const st = String(d.order.status ?? '');
    const orig = num(o.origSz);
    const remaining = num(o.sz) ?? 0;
    const state: OrderStatus['state'] =
      st === 'filled' ? 'filled' : st === 'open' ? 'open'
        : st.endsWith('Canceled') || st === 'canceled' ? 'canceled'
          : st.endsWith('Rejected') || st === 'rejected' ? 'rejected' : 'other';
    return {
      found: true, state, origSize: orig,
      filledSize: orig !== null ? Math.max(0, orig - remaining) : 0,
      avgPx: null, oid: o.oid !== undefined ? String(o.oid) : null, raw: d,
    };
  }

  async userFillsByTime(user: string, startTime: number): Promise<Fill[]> {
    const d = await this.post<any[]>({ type: 'userFillsByTime', user, startTime, aggregateByTime: false });
    return (Array.isArray(d) ? d : []).map(f => ({
      coin: String(f.coin), side: f.side === 'B' ? 'buy' : 'sell',
      size: num(f.sz) ?? 0, price: num(f.px) ?? 0, fee: num(f.fee) ?? 0, closedPnl: num(f.closedPnl) ?? 0,
      oid: String(f.oid), tid: String(f.tid), time: new Date(Number(f.time)), raw: f,
    }));
  }

  /** Max builder fee (tenths of bp) the user has approved for `builder`. */
  async maxBuilderFee(user: string, builder: string): Promise<number> {
    const d = await this.post<any>({ type: 'maxBuilderFee', user, builder });
    return num(d) ?? 0;
  }
}

export interface HlLiveOptions {
  network: 'mainnet' | 'testnet';
  agentKey: string;
  walletAddress: string;
  builder?: { address: string; feeTenthsBps: number };
  timeoutMs?: number;
}

/**
 * Live Hyperliquid adapter. Signs with the agent ("phantom") key; queries with the master wallet address.
 * Never retries order submission blindly: an ambiguous submission returns outcome 'unknown'
 * and the caller must resolve it with queryOrderByCloid.
 */
export class HyperliquidLive implements ExchangeAdapter {
  readonly mode = 'live' as const;
  readonly info: HlInfo;
  private wallet: ethers.Wallet;
  private lastNonce = 0;
  readonly isMainnet: boolean;

  constructor(private opts: HlLiveOptions) {
    const base = HL_URLS[opts.network];
    this.info = new HlInfo(base, opts.timeoutMs ?? 10_000);
    this.wallet = new ethers.Wallet(opts.agentKey);
    this.isMainnet = opts.network === 'mainnet';
  }

  get agentAddress() { return this.wallet.address; }
  get walletAddress() { return this.opts.walletAddress; }

  getMeta(force = false) { return this.info.meta(force); }

  async getAsset(coin: string): Promise<AssetMeta> {
    const a = (await this.info.meta()).find(m => m.name === coin);
    if (!a) throw new HlApiError(`Unknown Hyperliquid asset: ${coin}`);
    return a;
  }

  getMids() { return this.info.allMids(); }
  getAccount() { return this.info.clearinghouseState(this.opts.walletAddress); }

  private nonce(): number {
    const n = Math.max(Date.now(), this.lastNonce + 1);
    this.lastNonce = n;
    return n;
  }

  private async exchange(action: Record<string, unknown>, nonce = this.nonce()): Promise<any> {
    const signature = await signL1Action(this.wallet, action, null, nonce, this.isMainnet);
    const resp = await fetch(`${HL_URLS[this.opts.network]}/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, nonce, signature, vaultAddress: null }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
    });
    const text = await resp.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = text; }
    if (!resp.ok) throw new HlApiError(`HL exchange HTTP ${resp.status}: ${text.slice(0, 300)}`, resp.status, body);
    return body;
  }

  async setLeverage(coin: string, leverage: number, isolated: boolean): Promise<void> {
    const a = await this.getAsset(coin);
    const lev = Math.floor(leverage);
    if (lev < 1 || lev > a.maxLeverage) throw new HlApiError(`Leverage ${lev}x invalid for ${coin} (max ${a.maxLeverage}x)`);
    const body = await this.exchange({ type: 'updateLeverage', asset: a.index, isCross: !isolated, leverage: lev });
    if (body?.status !== 'ok') throw new HlApiError(`updateLeverage failed: ${JSON.stringify(body).slice(0, 300)}`, undefined, body);
  }

  async placeOrder(req: OrderRequest): Promise<OrderResult> {
    const a = await this.getAsset(req.coin);
    const wire = orderWire({ asset: a.index, isBuy: req.isBuy, px: req.limitPx, sz: req.size, reduceOnly: req.reduceOnly, tif: req.tif, cloid: req.cloid });
    const builder = req.builderFee !== false && this.opts.builder && this.opts.builder.address && this.opts.builder.feeTenthsBps > 0 ? this.opts.builder : undefined;
    const action = orderAction([wire], builder);
    const sent = { action, nonce: this.nonce() };
    let body: any;
    try {
      body = await this.exchange(action, sent.nonce);
    } catch (e) {
      // Timeout / network error / 5xx: the order MAY have been accepted.
      logger.warn({ cloid: req.cloid, err: errMsg(e) }, 'order submission ambiguous');
      return { outcome: 'unknown', filledSize: 0, avgPx: null, oid: null, error: errMsg(e), ambiguous: true, raw: null, sent };
    }
    return { ...parseOrderResponse(body, Number(req.size)), sent };
  }

  async queryOrderByCloid(cloid: string): Promise<OrderStatus> {
    const st = await this.info.orderStatusByCloid(this.opts.walletAddress, cloid);
    if (st.found && st.oid && st.filledSize > 0) {
      const fills = await this.fillsForOrder(st.oid, Date.now() - 7 * 86400_000);
      const sz = fills.reduce((s, f) => s + f.size, 0);
      if (sz > 0) st.avgPx = fills.reduce((s, f) => s + f.size * f.price, 0) / sz;
    }
    return st;
  }

  async fillsForOrder(oid: string, sinceMs: number): Promise<Fill[]> {
    // fills can lag the order response by a moment
    for (let i = 0; i < 3; i++) {
      const fills = (await this.info.userFillsByTime(this.opts.walletAddress, sinceMs)).filter(f => f.oid === oid);
      if (fills.length) return fills;
      await sleep(500);
    }
    return [];
  }

  async cancelByCloid(coin: string, cloid: string): Promise<void> {
    const a = await this.getAsset(coin);
    const body = await this.exchange({ type: 'cancelByCloid', cancels: [{ asset: a.index, cloid }] });
    if (body?.status !== 'ok') throw new HlApiError(`cancelByCloid failed: ${JSON.stringify(body).slice(0, 300)}`);
  }
}

/** Parse an /exchange order response into an OrderResult. Exported for tests. */
export function parseOrderResponse(body: any, requestedSize: number): OrderResult {
  if (body?.status !== 'ok') {
    const msg = typeof body?.response === 'string' ? body.response : JSON.stringify(body).slice(0, 300);
    return { outcome: 'rejected', filledSize: 0, avgPx: null, oid: null, error: msg, ambiguous: false, raw: body };
  }
  const st = body?.response?.data?.statuses?.[0];
  if (!st || typeof st !== 'object') {
    return { outcome: 'unknown', filledSize: 0, avgPx: null, oid: null, error: 'missing order status in response', ambiguous: true, raw: body };
  }
  if (st.filled) {
    const total = num(st.filled.totalSz) ?? 0;
    const avg = num(st.filled.avgPx);
    const partial = total + 1e-12 < requestedSize;
    return { outcome: partial ? 'partially_filled' : 'filled', filledSize: total, avgPx: avg, oid: String(st.filled.oid), error: null, ambiguous: false, raw: body };
  }
  if (st.resting) {
    return { outcome: 'resting', filledSize: 0, avgPx: null, oid: String(st.resting.oid), error: null, ambiguous: false, raw: body };
  }
  if (st.error) {
    return { outcome: 'rejected', filledSize: 0, avgPx: null, oid: null, error: String(st.error), ambiguous: false, raw: body };
  }
  return { outcome: 'unknown', filledSize: 0, avgPx: null, oid: null, error: `unrecognised status ${JSON.stringify(st)}`, ambiguous: true, raw: body };
}
