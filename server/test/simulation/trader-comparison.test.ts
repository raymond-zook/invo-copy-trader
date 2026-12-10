import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, positions } from '../helpers/flow.js';
import { compareTrader } from '../../src/traders/comparison.js';
import { runCommand } from '../../src/worker/commands.js';

let t: TestEnv; let traderId: string;
beforeEach(async () => {
  t = await makeTestEnv(); await setupTrading(t); await follow(t); await baseline(t);
  traderId = (await t.db.query(`SELECT id FROM traders WHERE invo_user_id='trader1'`)).rows[0].id;
});
afterEach(async () => { await t.close(); });

/** The trader trades SOL from `entry` to `close`; your copy fills at `fillIn` and `fillOut` (the market then). */
async function trade(id: string, o: { long?: boolean; entry: number; close: number; fillIn: number; fillOut: number }) {
  t.market.mids.SOL = o.fillIn;
  t.invo.post({ baseId: id, coin: 'SOL', long: o.long ?? true, lev: 10, entry: o.entry });
  await cycle(t);
  t.market.mids.SOL = o.fillOut;
  t.invo.post({ baseId: id, coin: 'SOL', long: o.long ?? true, lev: 10, entry: o.entry, open: false, closing: o.close });
  await cycle(t);
}

describe("trader vs your copies", () => {
  it('per trade: their move, yours, the fees and your return; too few trades to judge', async () => {
    await trade('c1', { entry: 140, close: 141.4, fillIn: 140.14, fillOut: 141.26 }); // +1.00% for them, +0.80% for you
    await trade('c2', { long: false, entry: 140, close: 140.7, fillIn: 139.93, fillOut: 140.77 }); // short: −0.50% / −0.60%
    const c = await compareTrader(t.db, traderId, 'paper');
    expect(c).toMatchObject({ mode: 'paper', compared: 2, notCompared: 0, traderWins: 1, copyWins: 1, winsLost: 0 });
    expect(c.verdict).toBe('Only 2 closed copies to compare so far: too few to judge.');
    const [short, long] = c.trades; // most recent first
    expect(long.traderMovePct).toBeCloseTo(1, 9);
    expect(long.copyMovePct).toBeCloseTo(((141.26 - 140.14) / 140.14) * 100, 9);
    expect(long.gapPct).toBeCloseTo(long.traderMovePct! - long.copyMovePct!, 9);
    expect(short.traderMovePct).toBeCloseTo(-0.5, 9);
    expect(short.copyMovePct).toBeCloseTo((-(140.77 - 139.93) / 139.93) * 100, 9);
    const [p2, p1] = await positions(t).then(ps => [...ps].sort((a, b) => +new Date(b.closed_at) - +new Date(a.closed_at)));
    for (const [tr, p] of [[short, p2], [long, p1]] as const) {
      const net = Number(p.realized_pnl) - Number(p.fees);
      expect(tr.net).toBeCloseTo(net, 9);
      const entryValue = Number(p.entry_price) * Number((await t.db.query(`SELECT size_after FROM position_updates WHERE position_id=$1 AND kind='open'`, [p.id])).rows[0].size_after);
      expect(tr.returnPct).toBeCloseTo((net / (entryValue / 10)) * 100, 9);
      expect(tr.feesPct).toBeCloseTo((Number(p.fees) / entryValue) * 100, 9);
    }
    expect(c.avgCostPct).toBeCloseTo(c.avgFeesPct! + c.avgGapPct!, 12);
  });

  it('small winning moves that costs turn into losses are called out', async () => {
    // four +0.10% wins for the trader, each a loss for you after worse prices and fees; one loss
    for (let i = 0; i < 4; i++) await trade(`w${i}`, { entry: 140, close: 140.14, fillIn: 140.03, fillOut: 140.11 });
    await trade('l1', { entry: 140, close: 139.3, fillIn: 140.03, fillOut: 139.28 });
    const c = await compareTrader(t.db, traderId, 'paper');
    expect(c).toMatchObject({ compared: 5, traderWins: 4, copyWins: 0, winsLost: 4 });
    expect(c.typicalMovePct).toBeCloseTo(0.1, 9);
    expect(c.net).toBeLessThan(0);
    expect(c.verdict).toMatch(/^Costs are eating this trader's gains: in 4 of 5 trades they made money but your copy lost\. Their typical move is 0\.10%, and a copy costs about 0\.\d\d%\.$/);
  });

  it("a copy you closed while the trader's trade is open is listed, not compared", async () => {
    t.invo.post({ baseId: 'm1', coin: 'SOL', long: true, lev: 10, entry: 140 });
    await cycle(t);
    const [p] = await positions(t);
    await runCommand(t.ctx, 'close_position', { positionId: p.id }, 'tester');
    const c = await compareTrader(t.db, traderId, 'paper');
    expect(c).toMatchObject({ compared: 0, notCompared: 1, verdict: 'No closed copies to compare yet.' });
    expect(c.trades[0]).toMatchObject({ comparable: false, traderMovePct: null, closeReason: 'manual_close' });
    expect(await compareTrader(t.db, traderId, 'live')).toMatchObject({ compared: 0, notCompared: 0, trades: [] }); // per mode
  });
});
