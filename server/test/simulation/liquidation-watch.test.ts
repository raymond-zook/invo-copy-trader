import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, positions } from '../helpers/flow.js';
import { checkLiquidationDistance, LIQ_WATCH_STATE } from '../../src/positions/liquidation-watch.js';

let t: TestEnv;
beforeEach(async () => { t = await makeTestEnv(); await setupTrading(t); await follow(t); await baseline(t); });
afterEach(async () => { await t.close(); });

const alerts = async () => (await t.db.query(`SELECT message FROM notifications WHERE kind='liquidation_warning' ORDER BY id`)).rows.map(r => r.message as string);

async function openSolLong10x() {
  t.invo.post({ baseId: 'l1', coin: 'SOL', long: true, lev: 10, entry: 140 });
  await cycle(t);
  const [p] = await positions(t);
  expect(p).toMatchObject({ coin: 'SOL', direction: 'long', status: 'open' });
  expect(Number(p.leverage)).toBe(10);
  const liq = (await t.ctx.exchanges.paper.getAccount()).positions[0].liquidationPx!;
  expect(liq).toBeGreaterThan(120);
  return (distancePct: number) => liq / (1 - distancePct / 100); // a long's price at that distance
}

describe('liquidation warnings', () => {
  it('within 3%: one warning; within 1%: a second; repeated only after the price was well clear', async () => {
    expect(await checkLiquidationDistance(t.ctx)).toBe(0); // no copies: nothing to watch
    const at = await openSolLong10x();
    t.market.mids.SOL = at(5);
    expect(await checkLiquidationDistance(t.ctx)).toBe(0);
    t.market.mids.SOL = at(2.5);
    expect(await checkLiquidationDistance(t.ctx)).toBe(1);
    expect(await checkLiquidationDistance(t.ctx)).toBe(0); // still there: no repeat
    const [m1] = await alerts();
    expect(m1).toMatch(/^⚠️ Near liquidation \(paper\): LONG SOL 10x is 2\.50% from its liquidation price — price [\d.,]+, liquidation [\d.,]+\. Unrealised P&L −\$\d+\.\d\d \(−\d+\.\d% of its \$\d+\.\d\d margin\)\. Your copy of @trader1\.$/);

    t.market.mids.SOL = at(0.8);
    expect(await checkLiquidationDistance(t.ctx)).toBe(1);
    expect((await alerts())[1]).toMatch(/^🚨 Very close to liquidation \(paper\): LONG SOL 10x is 0\.80% from its liquidation price/);

    t.market.mids.SOL = at(3.5); // recovering a little, then back: no new alerts
    expect(await checkLiquidationDistance(t.ctx)).toBe(0);
    t.market.mids.SOL = at(2.5);
    expect(await checkLiquidationDistance(t.ctx)).toBe(0);
    t.market.mids.SOL = at(6);   // well clear: watching again
    expect(await checkLiquidationDistance(t.ctx)).toBe(0);
    t.market.mids.SOL = at(2.5);
    expect(await checkLiquidationDistance(t.ctx)).toBe(1);
    expect(await alerts()).toHaveLength(3);
    expect((await t.db.query(`SELECT severity FROM system_events WHERE kind='liquidation_warning' ORDER BY id`)).rows.map(r => r.severity)).toEqual(['warn', 'error', 'warn']);
  });

  it('the distance is a setting', async () => {
    await t.ctx.settings.update('notifications', { liquidationWarningPct: 6 }, 'test');
    const at = await openSolLong10x();
    t.market.mids.SOL = at(5);
    expect(await checkLiquidationDistance(t.ctx)).toBe(1);
    expect((await alerts())[0]).toMatch(/is 5\.00% from its liquidation price/);
  });

  it('forgets a coin once its copies are closed', async () => {
    const at = await openSolLong10x();
    t.market.mids.SOL = at(2);
    expect(await checkLiquidationDistance(t.ctx)).toBe(1);
    expect(Object.keys((await t.ctx.state.get<Record<string, unknown>>(LIQ_WATCH_STATE)) ?? {})).toEqual(['paper:SOL:long']);
    t.invo.post({ baseId: 'l1', coin: 'SOL', long: true, lev: 10, entry: 140, open: false, closing: 139 });
    await cycle(t);
    expect((await positions(t))[0].status).toBe('closed');
    expect(await checkLiquidationDistance(t.ctx)).toBe(0);
    expect(await t.ctx.state.get(LIQ_WATCH_STATE)).toEqual({});
  });
});
