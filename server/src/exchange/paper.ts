import type pg from 'pg';
import { withTx, n } from '../db/pool.js';
import { roundTo } from '../lib/util.js';
import type {
  AccountState, AssetMeta, ExchangeAdapter, ExchangePosition, Fill, OrderRequest, OrderResult, OrderStatus,
} from './types.js';

export interface MarketData {
  meta(force?: boolean): Promise<AssetMeta[]>;
  allMids(): Promise<Record<string, number>>;
}

export interface PaperOptions {
  initialBalance: number;
  takerFeeRate: number;        // e.g. 0.00045
  builderFeeRate: number;      // e.g. 0.000035
  simulatedSlippageBps: number;// adverse move vs mid applied to each fill
  /** test hooks */
  faults?: PaperFaults;
}

/** Fault injection for simulation tests. All optional. */
export interface PaperFaults {
  /** fraction of requested size that fills (0..1). 1 = full fill. */
  fillRatio?: (req: OrderRequest) => number;
  /** throw a network-style error AFTER the order was applied (ambiguous submission) */
  ambiguousAfterApply?: (req: OrderRequest) => boolean;
  /** throw a network-style error BEFORE the order was applied */
  failBeforeApply?: (req: OrderRequest) => boolean;
  /** reject the order with a message */
  reject?: (req: OrderRequest) => string | null;
  /** override mid prices */
  mids?: () => Record<string, number> | null;
}

/**
 * Paper exchange: real market data (public Hyperliquid mainnet), simulated fills,
 * state persisted in Postgres so restarts behave exactly like live mode.
 * Enforces the same reduce-only semantics as Hyperliquid.
 */
export class PaperExchange implements ExchangeAdapter {
  readonly mode = 'paper' as const;
  constructor(private db: pg.Pool, private market: MarketData, private opts: PaperOptions) {}

  setFaults(f: PaperFaults | undefined) { this.opts.faults = f; }

  async ensureAccount(): Promise<void> {
    await this.db.query(
      'INSERT INTO paper_account(id, balance, initial) VALUES (1,$1,$1) ON CONFLICT (id) DO NOTHING',
      [this.opts.initialBalance],
    );
  }

  async resetAccount(balance: number): Promise<void> {
    await withTx(this.db, async c => {
      await c.query('DELETE FROM paper_positions');
      await c.query('DELETE FROM paper_leverage');
      await c.query(`INSERT INTO paper_account(id,balance,initial) VALUES (1,$1,$1)
        ON CONFLICT (id) DO UPDATE SET balance=$1, initial=$1, updated_at=now()`, [balance]);
    });
  }

  getMeta(force = false) { return this.market.meta(force); }

  async getAsset(coin: string): Promise<AssetMeta> {
    const a = (await this.market.meta()).find(m => m.name === coin);
    if (!a) throw new Error(`Unknown Hyperliquid asset: ${coin}`);
    return a;
  }

  async getMids(): Promise<Record<string, number>> {
    const o = this.opts.faults?.mids?.();
    return o ?? this.market.allMids();
  }

  async getAccount(): Promise<AccountState> {
    await this.ensureAccount();
    const mids = await this.getMids();
    const acct = (await this.db.query('SELECT balance FROM paper_account WHERE id=1')).rows[0];
    const rows = (await this.db.query('SELECT coin, szi, entry_px, leverage FROM paper_positions WHERE szi <> 0')).rows;
    let upnl = 0, margin = 0, ntl = 0;
    const positions: ExchangePosition[] = rows.map(r => {
      const szi = n(r.szi)!, entry = n(r.entry_px)!, lev = n(r.leverage)!;
      const mid = mids[r.coin] ?? entry;
      const u = szi * (mid - entry);
      const value = Math.abs(szi) * mid;
      const m = (Math.abs(szi) * entry) / lev;
      upnl += u; margin += m; ntl += value;
      const liq = szi > 0 ? entry * (1 - 1 / lev) : entry * (1 + 1 / lev); // simplified (no maintenance margin)
      return { coin: r.coin, szi, entryPx: entry, leverage: lev, leverageType: 'isolated', unrealizedPnl: u, liquidationPx: liq, marginUsed: m, positionValue: value };
    });
    const equity = n(acct.balance)! + upnl;
    return { equity, available: Math.max(0, equity - margin), marginUsed: margin, totalNotional: ntl, positions, fetchedAt: new Date() };
  }

  async setLeverage(coin: string, leverage: number): Promise<void> {
    const a = await this.getAsset(coin);
    const lev = Math.floor(leverage);
    if (lev < 1 || lev > a.maxLeverage) throw new Error(`Leverage ${lev}x invalid for ${coin} (max ${a.maxLeverage}x)`);
    await this.db.query(`INSERT INTO paper_leverage(coin, leverage) VALUES ($1,$2)
      ON CONFLICT (coin) DO UPDATE SET leverage=$2`, [coin, lev]);
  }

  async placeOrder(req: OrderRequest): Promise<OrderResult> {
    const f = this.opts.faults;
    if (f?.failBeforeApply?.(req)) {
      return { outcome: 'unknown', filledSize: 0, avgPx: null, oid: null, error: 'simulated network error (before apply)', ambiguous: true, raw: null };
    }
    const rej = f?.reject?.(req);
    if (rej) return this.recordRejected(req, rej);

    const mids = await this.getMids();
    const mid = mids[req.coin];
    if (!mid) return this.recordRejected(req, `No mid price for ${req.coin}`);
    const slip = this.opts.simulatedSlippageBps / 10_000;
    const px = req.isBuy ? mid * (1 + slip) : mid * (1 - slip);
    const limit = Number(req.limitPx);
    if (req.isBuy ? px > limit : px < limit) {
      return this.recordRejected(req, 'Order could not immediately match against any resting orders.');
    }
    const ratio = Math.max(0, Math.min(1, f?.fillRatio?.(req) ?? 1));
    const asset = await this.getAsset(req.coin);
    const step = 10 ** -asset.szDecimals;
    let fillSz = roundTo(Number(req.size) * ratio, asset.szDecimals, 'floor');

    const result = await withTx(this.db, async c => {
      await c.query('SELECT 1 FROM paper_account WHERE id=1 FOR UPDATE');
      const posRow = (await c.query('SELECT szi, entry_px, leverage FROM paper_positions WHERE coin=$1', [req.coin])).rows[0];
      const szi = posRow ? n(posRow.szi)! : 0;
      const signed = req.isBuy ? 1 : -1;
      if (req.reduceOnly) {
        // Hyperliquid semantics: reduce-only may only shrink |szi|, never flip or open.
        if (szi === 0 || Math.sign(szi) === signed) {
          return { rejected: 'Reduce only order would increase position.' } as const;
        }
        fillSz = Math.min(fillSz, Math.abs(szi));
      }
      if (fillSz <= 0) return { rejected: 'Order could not immediately match against any resting orders.' } as const;

      const levRow = (await c.query('SELECT leverage FROM paper_leverage WHERE coin=$1', [req.coin])).rows[0];
      const lev = posRow ? n(posRow.leverage)! : levRow ? n(levRow.leverage)! : 1;
      const notional = fillSz * px;
      const fee = notional * (this.opts.takerFeeRate + this.opts.builderFeeRate);

      // margin check for risk-increasing part
      if (!req.reduceOnly && (szi === 0 || Math.sign(szi) === signed)) {
        const acct = await this.getAccountTx(c, mids);
        if (notional / lev + fee > acct.available) return { rejected: 'Insufficient margin to place order.' } as const;
      }

      let newSzi = roundTo(szi + signed * fillSz, 10, 'round');
      if (Math.abs(newSzi) < step / 2) newSzi = 0;
      let entry = posRow ? n(posRow.entry_px)! : px;
      let closedPnl = 0;
      if (szi === 0 || Math.sign(szi) === signed) {
        entry = szi === 0 ? px : (Math.abs(szi) * entry + fillSz * px) / (Math.abs(szi) + fillSz);
      } else {
        const closing = Math.min(Math.abs(szi), fillSz);
        closedPnl = Math.sign(szi) * closing * (px - entry);
        if (Math.sign(newSzi) !== 0 && Math.sign(newSzi) !== Math.sign(szi)) entry = px; // flipped (non reduce-only)
      }
      await c.query('UPDATE paper_account SET balance = balance + $1 - $2, updated_at=now() WHERE id=1', [closedPnl, fee]);
      if (newSzi === 0) await c.query('DELETE FROM paper_positions WHERE coin=$1', [req.coin]);
      else await c.query(`INSERT INTO paper_positions(coin, szi, entry_px, leverage) VALUES ($1,$2,$3,$4)
        ON CONFLICT (coin) DO UPDATE SET szi=$2, entry_px=$3, updated_at=now()`, [req.coin, newSzi, entry, lev]);
      const o = await c.query(`INSERT INTO paper_orders(cloid, coin, side, state, orig_size, filled_size, avg_px)
        VALUES ($1,$2,$3,'filled',$4,$5,$6) RETURNING oid`, [req.cloid, req.coin, req.isBuy ? 'buy' : 'sell', req.size, fillSz, px]);
      const oid = String(o.rows[0].oid);
      await c.query(`INSERT INTO paper_fills(oid, coin, side, size, price, fee, closed_pnl) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [oid, req.coin, req.isBuy ? 'buy' : 'sell', fillSz, px, fee, closedPnl]);
      return { oid, fillSz, px } as const;
    });

    if ('rejected' in result) return this.recordRejected(req, result.rejected!);
    if (f?.ambiguousAfterApply?.(req)) {
      return { outcome: 'unknown', filledSize: 0, avgPx: null, oid: null, error: 'simulated timeout (after apply)', ambiguous: true, raw: null };
    }
    const partial = result.fillSz + 1e-12 < Number(req.size);
    return {
      outcome: partial ? 'partially_filled' : 'filled', filledSize: result.fillSz, avgPx: result.px,
      oid: result.oid, error: null, ambiguous: false,
      raw: { status: 'ok', paper: true, response: { type: 'order', data: { statuses: [{ filled: { totalSz: String(result.fillSz), avgPx: String(result.px), oid: result.oid } }] } } },
    };
  }

  private async getAccountTx(c: pg.PoolClient, mids: Record<string, number>) {
    const bal = n((await c.query('SELECT balance FROM paper_account WHERE id=1')).rows[0].balance)!;
    const rows = (await c.query('SELECT coin, szi, entry_px, leverage FROM paper_positions')).rows;
    let upnl = 0, margin = 0;
    for (const r of rows) {
      const szi = n(r.szi)!, e = n(r.entry_px)!, l = n(r.leverage)!;
      upnl += szi * ((mids[r.coin] ?? e) - e);
      margin += (Math.abs(szi) * e) / l;
    }
    return { equity: bal + upnl, available: bal + upnl - margin };
  }

  private async recordRejected(req: OrderRequest, error: string): Promise<OrderResult> {
    await this.db.query(`INSERT INTO paper_orders(cloid, coin, side, state, orig_size, filled_size)
      VALUES ($1,$2,$3,'rejected',$4,0) ON CONFLICT (cloid) DO NOTHING`, [req.cloid, req.coin, req.isBuy ? 'buy' : 'sell', req.size]);
    return { outcome: 'rejected', filledSize: 0, avgPx: null, oid: null, error, ambiguous: false, raw: { status: 'ok', paper: true, error } };
  }

  async queryOrderByCloid(cloid: string): Promise<OrderStatus> {
    const r = (await this.db.query('SELECT * FROM paper_orders WHERE cloid=$1', [cloid])).rows[0];
    if (!r) return { found: false, state: 'not_found', origSize: null, filledSize: 0, avgPx: null, oid: null, raw: null };
    return {
      found: true, state: r.state === 'filled' ? 'filled' : 'rejected', origSize: n(r.orig_size),
      filledSize: n(r.filled_size) ?? 0, avgPx: n(r.avg_px), oid: String(r.oid), raw: r,
    };
  }

  async fillsForOrder(oid: string): Promise<Fill[]> {
    const rows = (await this.db.query('SELECT * FROM paper_fills WHERE oid=$1', [oid])).rows;
    return rows.map(r => ({
      coin: r.coin, side: r.side, size: n(r.size)!, price: n(r.price)!, fee: n(r.fee)!, closedPnl: n(r.closed_pnl)!,
      oid: String(r.oid), tid: `paper-${r.tid}`, time: r.created_at, raw: r,
    }));
  }

  async cancelByCloid(): Promise<void> { /* IOC only in paper: nothing rests */ }
}
