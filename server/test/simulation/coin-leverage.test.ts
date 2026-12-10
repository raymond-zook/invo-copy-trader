import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { paperLiquidationPx } from '../../src/exchange/paper.js';
import { checkPaperLiquidations } from '../../src/positions/paper-liquidation.js';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, positions, signals } from '../helpers/flow.js';

// The test exchange lists DOGE with a 10x maximum and BTC with 40x (helpers/harness.ts).
describe("coin leverage share: copies use at most a % of the coin's maximum leverage", () => {
  let t: TestEnv;
  afterEach(async () => { await t.close(); });

  async function start(trading: Record<string, unknown>) {
    t = await makeTestEnv();
    await follow(t);
    await setupTrading(t, { trading: { maxLeverage: 20, ...trading } });
    await baseline(t);
  }
  const decision = async () => (await t.db.query(`SELECT decision, reasons, deviations FROM copy_decisions ORDER BY id DESC LIMIT 1`)).rows[0];
  const paperLev = async (coin: string) => (await t.ctx.exchanges.paper.getAccount()).positions.find(p => p.coin === coin);
  const copiedAlerts = async () => (await t.db.query(`SELECT message FROM notifications WHERE kind='trade_copied' ORDER BY id`)).rows.map(r => r.message as string);

  describe('off (the default)', () => {
    beforeEach(async () => { await start({}); });
    it('copies a 10x DOGE trade at 10x', async () => {
      t.invo.post({ baseId: 'd1', coin: 'DOGE', long: true, lev: 10, entry: 0.2 });
      await cycle(t);
      const [p] = await positions(t);
      expect(p).toMatchObject({ coin: 'DOGE', status: 'open' });
      expect(Number(p.leverage)).toBe(10);
      expect((await paperLev('DOGE'))?.leverage).toBe(10);
      expect(await copiedAlerts()).toEqual([expect.stringMatching(/^✅ Copied .*: open LONG DOGE .* \(paper\)$/)]);
    });
    it('a 6% drop liquidates that 10x copy (liquidation about 5% away)', async () => {
      t.invo.post({ baseId: 'd1', coin: 'DOGE', long: true, lev: 10, entry: 0.2 });
      await cycle(t);
      t.market.mids.DOGE = 0.2 * 0.94;
      expect(await checkPaperLiquidations(t.ctx)).toBe(1);
      expect((await positions(t))[0]).toMatchObject({ status: 'closed', close_reason: 'liquidated' });
    });
  });

  describe('50%, lower', () => {
    beforeEach(async () => { await start({ coinLeverageCapPct: 50 }); });

    it('copies a 10x DOGE trade at 5x, same position size, with the liquidation price twice as far', async () => {
      t.invo.post({ baseId: 'd1', coin: 'DOGE', long: true, lev: 10, entry: 0.2 });
      await cycle(t);
      const [p] = await positions(t);
      expect(p).toMatchObject({ coin: 'DOGE', status: 'open' });
      expect(Number(p.leverage)).toBe(5);
      expect(Number(p.size) * Number(p.entry_price)).toBeCloseTo(50, 0); // fixed $50 position, as without the rule
      const acct = await paperLev('DOGE');
      expect(acct?.leverage).toBe(5);
      expect(acct?.liquidationPx).toBeCloseTo(paperLiquidationPx(Number(p.size), Number(p.entry_price), 5, 10), 9);
      expect(acct?.marginUsed).toBeCloseTo(Number(p.size) * Number(p.entry_price) / 5, 1);
      const d = await decision();
      expect(d.decision).toBe('accept');
      expect(d.deviations).toEqual(["leverage lowered from 10x to 5x (copies use at most 50% of DOGE's 10x maximum on Hyperliquid): liquidation 16% away instead of 5%"]);
      expect(await copiedAlerts()).toEqual([expect.stringMatching(/^✅ Copied .*: open LONG DOGE .* \(paper\), at 5x instead of 10x \(liquidation 16% away instead of 5%\)$/)]);
    });

    it('the same 6% drop leaves the 5x copy open', async () => {
      t.invo.post({ baseId: 'd1', coin: 'DOGE', long: true, lev: 10, entry: 0.2 });
      await cycle(t);
      t.market.mids.DOGE = 0.2 * 0.94;
      expect(await checkPaperLiquidations(t.ctx)).toBe(0);
      expect((await positions(t))[0].status).toBe('open');
    });

    it('leaves BTC at 10x alone (40x maximum: the share allows 20x)', async () => {
      t.invo.post({ baseId: 'b1', coin: 'BTC', long: false, lev: 10, entry: 100000 });
      await cycle(t);
      const [p] = await positions(t);
      expect(Number(p.leverage)).toBe(10);
      expect((await decision()).deviations).toEqual([]);
    });
  });

  describe('50%, skip', () => {
    beforeEach(async () => { await start({ coinLeverageCapPct: 50, coinLeverageCapPolicy: 'skip' }); });
    it('does not copy a 10x DOGE trade, and says why; a 5x one is copied', async () => {
      t.invo.post({ baseId: 'd1', coin: 'DOGE', long: true, lev: 10, entry: 0.2 });
      await cycle(t);
      expect(await positions(t)).toEqual([]);
      const [s] = await signals(t);
      expect(s.status).toBe('rejected');
      expect(s.status_reason).toBe("leverage 10x is more than 50% of DOGE's 10x maximum on Hyperliquid (liquidation would be 5% away)");

      t.invo.post({ baseId: 'd2', coin: 'DOGE', long: true, lev: 5, entry: 0.2 });
      await cycle(t);
      const [p] = await positions(t);
      expect(p).toMatchObject({ coin: 'DOGE', status: 'open' });
      expect(Number(p.leverage)).toBe(5);
    });
  });
});
