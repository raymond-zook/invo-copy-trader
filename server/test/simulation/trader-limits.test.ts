import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow } from '../helpers/flow.js';
import { TraderService } from '../../src/traders/service.js';

let t: TestEnv;
const traderId = async (u: string) => (await t.db.query(`SELECT id FROM traders WHERE invo_user_id=$1`, [u])).rows[0].id as string;
const setWinRate = async (u: string, winRate: number, closedPositions = 100) =>
  t.db.query(`UPDATE traders SET stats=$2 WHERE invo_user_id=$1`, [u, JSON.stringify({ winRate, closedPositions, wonPositions: 1, lostPositions: 1 })]);
async function last() {
  const d = (await t.db.query(`SELECT decision, reasons, sizing, deviations FROM copy_decisions ORDER BY id DESC LIMIT 1`)).rows[0];
  return { decision: d.decision as string, reasons: d.reasons as string[], notional: d.sizing?.notional as number | undefined, deviations: (d.deviations ?? []) as string[] };
}
let seq = 0;
async function open(trader: string, coin: string) {
  t.invo.post({ trader, baseId: `L${++seq}`, coin, long: true, lev: 5, entry: t.market.mids[coin], size: 1 });
  await cycle(t);
  return last();
}
const setRisk = (patch: Record<string, unknown>) => t.ctx.settings.update('risk', patch, 'test');
const override = async (u: string, o: Record<string, unknown>) => new TraderService(t.ctx).updateCopySettings(await traderId(u), { override: o }, 'test');

beforeEach(async () => {
  t = await makeTestEnv();
  await follow(t, 'strong');
  await follow(t, 'weak');
  // $100 fixed copies; ETH/SOL/BTC/DOGE are separate coins, so only the trader limits can stop them
  await setupTrading(t, {
    trading: { sizingMode: 'fixed_usd', fixedUsd: 100, maxPositionUsd: 2000, maxOpenPositions: 20 },
    risk: { maxExposurePerTraderUsd: 1000, maxExposurePerAssetUsd: 2000, maxTotalExposureUsd: 5000 },
  });
  await setWinRate('strong', 90);
  await setWinRate('weak', 80);
  await baseline(t);
});
afterEach(async () => { await t.close(); });

describe('per-trader open-copy limit', () => {
  it('off by default: one trader can hold many copies', async () => {
    for (const c of ['ETH', 'SOL', 'BTC', 'DOGE']) expect(await open('strong', c)).toMatchObject({ decision: 'accept' });
  });

  it('when set, new positions past it are rejected for that trader only', async () => {
    await setRisk({ maxOpenCopiesPerTrader: 2 });
    expect(await open('strong', 'ETH')).toMatchObject({ decision: 'accept' });
    expect(await open('strong', 'SOL')).toMatchObject({ decision: 'accept' });
    expect(await open('strong', 'BTC')).toMatchObject({ decision: 'reject', reasons: ['this trader already has 2 open copies (max 2)'] });
    expect(await open('weak', 'BTC')).toMatchObject({ decision: 'accept' });
  });

  it("a trader's own number applies even with the default off, and wins over the default", async () => {
    await override('weak', { maxOpenCopies: 1 });
    expect(await open('weak', 'ETH')).toMatchObject({ decision: 'accept' });
    expect(await open('weak', 'SOL')).toMatchObject({ decision: 'reject', reasons: ['this trader already has 1 open copy (max 1)'] });
    await setRisk({ maxOpenCopiesPerTrader: 1 });
    await override('strong', { maxOpenCopies: 3 });
    for (const c of ['ETH', 'SOL', 'BTC']) expect(await open('strong', c)).toMatchObject({ decision: 'accept' });
    expect(await open('strong', 'DOGE')).toMatchObject({ decision: 'reject' });
  });
});

describe('per-trader dollar limit by win rate', () => {
  beforeEach(async () => {
    await t.ctx.settings.update('trading', { fixedUsd: 200 }, 'test');
    await setRisk({ traderLimitByWinRate: true, traderLimitHighUsd: 500, traderLimitLowUsd: 250 });
  });

  it('a trader below the threshold gets the low limit (the trade is shrunk to fit), one above gets the high one', async () => {
    expect(await open('weak', 'ETH')).toMatchObject({ decision: 'accept' }); // $200 of $250
    const b = await open('weak', 'SOL'); // $50 left
    expect(b.decision).toBe('accept');
    expect(b.notional!).toBeLessThanOrEqual(50.5);
    expect(b.notional!).toBeGreaterThan(48);
    expect(b.deviations.join(' ')).toContain('stays at the $250 limit');

    expect(await open('strong', 'ETH')).toMatchObject({ decision: 'accept', notional: expect.closeTo(200, 0) });
    expect(await open('strong', 'SOL')).toMatchObject({ decision: 'accept' });
    const c = await open('strong', 'BTC'); // $100 left of $500
    expect(c.deviations.join(' ')).toContain('stays at the $500 limit');
  });

  it('with the reject policy the message says which limit and why', async () => {
    await setRisk({ traderLimitPolicy: 'reject' });
    await open('weak', 'ETH');
    const r = await open('weak', 'SOL');
    expect(r.decision).toBe('reject');
    expect(r.reasons[0]).toMatch(/^trader exposure would be \$\d+\.\d\d \(max \$250, win rate 80%, below 85%\)$/);
  });

  it("a trader with no closed trades counts as below; a trader's own limit still wins", async () => {
    await t.db.query(`UPDATE traders SET stats='{}' WHERE invo_user_id='strong'`);
    await open('strong', 'ETH');
    expect((await open('strong', 'SOL')).deviations.join(' ')).toContain('stays at the $250 limit');
    await override('weak', { maxExposureUsd: 1000 });
    for (const c of ['ETH', 'SOL', 'BTC']) {
      const r = await open('weak', c);
      expect(r.decision).toBe('accept');
      expect(r.notional!).toBeGreaterThan(198); // the full $200, less lot rounding (SOL: 0.01 at $140)
    }
  });
});
