import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { paperLiquidationPx } from '../../src/exchange/paper.js';
import { checkPaperLiquidations } from '../../src/positions/paper-liquidation.js';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, orders, positions, signals } from '../helpers/flow.js';

describe('Hyperliquid liquidation price (paper)', () => {
  it('follows the isolated-margin formula with maintenance margin = 1 / (2 × max leverage)', () => {
    // long 10x on a 25x-max asset: (100 − 10) / (1 − 0.02)
    expect(paperLiquidationPx(1, 100, 10, 25)).toBeCloseTo(91.8367, 3);
    // short 40x on a 40x-max asset: (100 + 2.5) / (1 + 0.0125) → liquidated after a ~1.23% rise
    expect(paperLiquidationPx(-1, 100, 40, 40)).toBeCloseTo(101.2346, 3);
    // 1x long is never liquidated
    expect(paperLiquidationPx(1, 100, 1, 50)).toBe(0);
  });

  it('matches the price Hyperliquid showed for a real ETH 25x isolated long (entry 1519.1 → 1489.31) within 0.1%', () => {
    const px = paperLiquidationPx(0.106, 1519.1, 25, 25);
    expect(Math.abs(px - 1489.31) / 1489.31).toBeLessThan(0.001);
  });
});

describe('simulated liquidation of paper copies', () => {
  let t: TestEnv;
  beforeEach(async () => {
    t = await makeTestEnv();
    await follow(t);
    await setupTrading(t, { trading: { maxLeverage: 40 } });
    await baseline(t);
  });
  afterEach(async () => { await t.close(); });

  const notes = async () => (await t.db.query(`SELECT message FROM notifications WHERE kind='position_closed' ORDER BY id`)).rows.map(r => r.message);
  const balance = async () => Number((await t.db.query('SELECT balance FROM paper_account WHERE id=1')).rows[0].balance);

  async function openBtcShort40x() {
    t.invo.post({ baseId: 'b1', coin: 'BTC', long: false, lev: 40, entry: 100000 });
    await cycle(t);
    const [p] = await positions(t);
    expect(p).toMatchObject({ coin: 'BTC', direction: 'short', status: 'open' });
    expect(Number(p.leverage)).toBe(40);
    return p;
  }

  it('a 40x short is liquidated once price reaches the liquidation price — not before', async () => {
    const p = await openBtcShort40x();
    const size = Number(p.size);
    const acct = await t.ctx.exchanges.paper.getAccount();
    const liq = acct.positions[0].liquidationPx!;
    expect(liq).toBeCloseTo(paperLiquidationPx(-size, Number(p.entry_price), 40, 40), 6);

    t.market.mids.BTC = liq - 50; // just short of it
    expect(await checkPaperLiquidations(t.ctx)).toBe(0);
    expect((await positions(t))[0].status).toBe('open');

    const before = await balance();
    t.market.mids.BTC = 101300;   // past it (≈ +1.3%)
    expect(await checkPaperLiquidations(t.ctx)).toBe(1);
    const [after] = await positions(t);
    expect(after).toMatchObject({ status: 'closed', close_reason: 'liquidated' });
    expect(Number(after.size)).toBe(0);
    const net = Number(after.realized_pnl) - Number(after.fees);
    const margin = size * Number(p.entry_price) / 40;
    const expected = -(size * (101300 - Number(p.entry_price))) - size * 101300 * 0.00045;
    expect(net).toBeCloseTo(expected + (Number(p.realized_pnl) - Number(p.fees)), 6); // plus the opening fee already booked
    expect(-net).toBeLessThan(margin);
    expect(await balance()).toBeCloseTo(before + (net - (Number(p.realized_pnl) - Number(p.fees))), 6);
    expect((await t.ctx.exchanges.paper.getAccount()).positions).toHaveLength(0);
    const upd = (await t.db.query(`SELECT kind, size_after FROM position_updates WHERE position_id=$1 ORDER BY id`, [p.id])).rows.at(-1);
    expect(upd).toMatchObject({ kind: 'liquidation' });
    const [msg] = await notes();
    expect(msg).toMatch(/^💥 LIQUIDATED \(paper\): your copy of @trader1: SHORT BTC 40x — price 101,300 reached the liquidation price 101,\d{3}(\.\d+)?\. Lost \$\d+\.\d\d of its \$\d+\.\d\d margin; return −\d+\.\d\d% including all fees\.$/);
    expect(msg).toContain(`; return −${Math.abs((net / margin) * 100).toFixed(2)}% including all fees.`); // the whole copy, opening fee included

    // checking again does nothing; the trader's later close finds nothing to close and sends no order
    expect(await checkPaperLiquidations(t.ctx)).toBe(0);
    const nOrders = (await orders(t)).length;
    t.invo.post({ baseId: 'b1', coin: 'BTC', long: false, lev: 40, entry: 100000, open: false, closing: 101000 });
    await cycle(t);
    expect((await orders(t)).length).toBe(nOrders);
    expect((await signals(t)).at(-1)).toMatchObject({ event_type: 'close', status: 'ignored' });
  });

  it('a price gap far past the liquidation price never loses more than the margin (isolated)', async () => {
    const p = await openBtcShort40x();
    const margin = Number(p.size) * Number(p.entry_price) / 40;
    const realizedBefore = Number(p.realized_pnl) - Number(p.fees);
    t.market.mids.BTC = 110000;   // +10%: 4× the margin
    await checkPaperLiquidations(t.ctx);
    const [after] = await positions(t);
    expect(Number(after.realized_pnl) - Number(after.fees) - realizedBefore).toBeCloseTo(-margin, 6);
  });

  it('two copies of the same coin share the liquidation loss by size', async () => {
    t.invo.post({ baseId: 'e1', coin: 'ETH', long: true, lev: 10, entry: 3500 });
    await cycle(t);
    t.invo.post({ baseId: 'e2', coin: 'ETH', long: true, lev: 10, entry: 3500 });
    await cycle(t);
    const open = await positions(t);
    expect(open.filter(x => x.status === 'open')).toHaveLength(2);
    const liq = (await t.ctx.exchanges.paper.getAccount()).positions[0].liquidationPx!;
    expect(liq).toBeCloseTo(3500 * 0.9 / 0.98, 1); // 10x on a 25x-max asset: ≈ 8.2% drop
    const before = await balance();
    t.market.mids.ETH = 3200;
    expect(await checkPaperLiquidations(t.ctx)).toBe(1);
    const closed = await positions(t);
    expect(closed.every(x => x.status === 'closed' && x.close_reason === 'liquidated')).toBe(true);
    const losses = (await t.db.query(`SELECT position_id, realized_pnl - fee AS net FROM position_updates WHERE kind='liquidation'`)).rows;
    expect(losses).toHaveLength(2);
    const total = losses.reduce((s, r) => s + Number(r.net), 0);
    expect(total).toBeCloseTo((await balance()) - before, 6); // copies account for the whole exchange loss
    const bySize = closed.map(x => ({ size: Number(open.find(o => o.id === x.id)!.size), net: Number(losses.find(l => l.position_id === x.id)!.net) }));
    expect(bySize[0].net / bySize[0].size).toBeCloseTo(bySize[1].net / bySize[1].size, 6);
    expect(await notes()).toHaveLength(2);
  });
});
