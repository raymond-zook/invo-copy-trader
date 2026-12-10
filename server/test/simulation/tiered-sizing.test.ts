import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, paperSzi } from '../helpers/flow.js';
import { TraderService } from '../../src/traders/service.js';

let t: TestEnv;
const traderId = async (u: string) => (await t.db.query(`SELECT id FROM traders WHERE invo_user_id=$1`, [u])).rows[0].id as string;
/** the trader's Invo win rate as stored by the stats refresh (what the trader page shows) */
const setWinRate = async (u: string, winRate: number, closedPositions = 100) =>
  t.db.query(`UPDATE traders SET stats=$2 WHERE invo_user_id=$1`, [u, JSON.stringify({ winRate, closedPositions, wonPositions: 1, lostPositions: 1 })]);
/** the sizing explanation recorded for the most recent decision */
async function last() {
  const d = (await t.db.query(`SELECT decision, reasons, sizing, deviations FROM copy_decisions ORDER BY id DESC LIMIT 1`)).rows[0];
  const steps: any[] = d?.sizing?.steps ?? [];
  const get = (k: string) => steps.find(x => x.step === k);
  return {
    decision: d?.decision as string, reasons: d?.reasons as string[], mode: get('mode')?.value,
    pct: get('notional = base × tier%/100')?.note as string | undefined, freeCash: get('free_cash = equity − open_position_value')?.value as number | undefined,
    base: get('base') as { value: number; note: string } | undefined,
    fit: get('fit_to_trader_limit'), deviations: (d?.deviations ?? []) as string[],
    open: get('open_positions')?.value as number | undefined, winRate: get('trader_win_rate'), notional: d?.sizing?.notional as number | undefined,
  };
}
let seq = 0;
async function open(trader: string, coin: string, long = true, baseId = `b${++seq}`, size = 1) {
  t.invo.post({ trader, baseId, coin, long, lev: 5, entry: t.market.mids[coin], size });
  await cycle(t);
  return last();
}
/** a trader's copies at current prices (what the per-trader limit counts) */
const exposure = async (u: string) => Number((await t.db.query(
  `SELECT COALESCE(SUM(p.size * CASE p.coin WHEN 'BTC' THEN 100000 WHEN 'ETH' THEN 3500 WHEN 'SOL' THEN 140 ELSE 0.2 END), 0) AS v
     FROM positions p JOIN traders t ON t.id=p.trader_id WHERE t.invo_user_id=$1 AND p.status='open'`, [u])).rows[0].v);

beforeEach(async () => {
  t = await makeTestEnv();
  await follow(t, 'strong');
  await follow(t, 'weak');
  // the tiered defaults: 20% / 10% of the whole balance below 4 open copies, 25% / 10% of what is left from 4 open,
  // win-rate threshold 85%
  await setupTrading(t, {
    trading: { sizingMode: 'tiered', maxPositionUsd: 2000, sizeOverCapPolicy: 'reject' },
    risk: { maxExposurePerTraderUsd: 2000, maxExposurePerAssetUsd: 2000 },
  });
  await setWinRate('strong', 90);
  await setWinRate('weak', 84.9);
  await baseline(t);
});
afterEach(async () => { await t.close(); });

describe('tiered sizing through the signal pipeline', () => {
  it('20% / 10% of the whole balance while fewer than 4 copies are open, then 25% / 10% of what is left', async () => {
    const a = await open('strong', 'SOL');
    expect(a).toMatchObject({ decision: 'accept', mode: 'tiered', pct: '20%', open: 0, base: { value: 1000, note: 'whole balance (account value)' } });
    expect(a.notional).toBeCloseTo(198.8, 6); // $200 floored to SOL's 0.01 lot at $140
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(1.42, 6);

    const b = await open('weak', 'ETH');
    expect(b).toMatchObject({ decision: 'accept', pct: '10%', open: 1 });
    // still the whole balance (account value, less the first trade's fee), not what is left
    expect(b.base!.value).toBeCloseTo(1000 - 198.8 * 0.000485, 2);
    expect(b.notional!).toBeLessThanOrEqual(b.base!.value * 0.1);
    expect(b.notional!).toBeGreaterThan(b.base!.value * 0.1 - 0.35); // ETH's 0.0001 lot at $3500

    const c = await open('strong', 'BTC');
    expect(c).toMatchObject({ decision: 'accept', pct: '20%', open: 2 });
    expect(c.notional!).toBeGreaterThan(198.9); // ~20% of ~$999.8, floored to BTC's $1 lot
    expect(await open('weak', 'DOGE')).toMatchObject({ decision: 'accept', pct: '10%', open: 3 });

    const e = await open('strong', 'SOL'); // 4 copies open now: the busy row, of what is left
    expect(e).toMatchObject({ decision: 'accept', pct: '25%', open: 4 });
    expect(e.base!.note).toBe('what is left (account value − open positions)');
    expect(e.base!.value).toBeCloseTo(e.freeCash!, 9);
    expect(e.freeCash!).toBeGreaterThan(400); // ~$1000 less ~$597 of positions
    expect(e.freeCash!).toBeLessThan(405);
    expect(e.winRate).toMatchObject({ value: 90, note: 'at or above 85%' });
    expect(e.notional!).toBeLessThanOrEqual(e.freeCash! * 0.25); // rounded down to SOL's 0.01 lot ($1.40)
    expect(e.notional!).toBeGreaterThan(e.freeCash! * 0.25 - 1.4);
    const f = await open('weak', 'ETH');
    expect(f).toMatchObject({ decision: 'accept', pct: '10%', open: 5 });
    expect(f.base!.note).toBe('what is left (account value − open positions)');
  });

  it('a trader exactly at the threshold gets the higher tier; one with no closed trades gets the lower', async () => {
    await setWinRate('strong', 85);
    expect(await open('strong', 'SOL')).toMatchObject({ pct: '20%' });
    await setWinRate('weak', 0, 0); // Invo shows 0% when the trader has no closed trades: unknown, not 0%
    const r = await open('weak', 'ETH');
    expect(r).toMatchObject({ pct: '10%' });
    expect(r.winRate).toMatchObject({ value: null, note: 'unknown: counts as below 85%' });
  });

  it('changed numbers apply to the next trade', async () => {
    await t.ctx.settings.update('trading', { tierOpenPositions: 1, tierHighPct: 30, tierBusyPct: 5, tierBusyLowPct: 2 }, 'test');
    expect(await open('strong', 'SOL')).toMatchObject({ pct: '30%', open: 0 });
    expect(await open('strong', 'ETH')).toMatchObject({ pct: '5%', open: 1 });
    expect(await open('weak', 'BTC')).toMatchObject({ pct: '2%', open: 2 });
  });

  it('a trade that would pass the per-trader limit is shrunk so the trader totals the limit', async () => {
    await t.ctx.settings.update('risk', { maxExposurePerTraderUsd: 300 }, 'test');
    expect(await open('strong', 'SOL')).toMatchObject({ decision: 'accept', pct: '20%' }); // $198.80
    const r = await open('strong', 'ETH'); // 20% of ~$801 = ~$160 would take the trader to ~$359
    expect(r).toMatchObject({ decision: 'accept', pct: '20%' });
    expect(r.notional!).toBeCloseTo(101.15, 1); // $300 − $198.80, rounded down to ETH's 0.0001 lot
    expect(r.fit).toMatchObject({ step: 'fit_to_trader_limit' });
    expect(r.deviations[0]).toMatch(/^size reduced from \$1\d\d\.\d\d to \$101\.15 so the trader's total stays at the \$300 limit$/);
    const total = await exposure('strong');
    expect(total).toBeLessThanOrEqual(300);
    expect(total).toBeGreaterThan(299.6);
    // another trader is not affected
    expect(await open('weak', 'BTC')).toMatchObject({ decision: 'accept', fit: undefined });
  });

  it('when less than the minimum trade is left under the limit, the trade is rejected', async () => {
    await t.ctx.settings.update('risk', { maxExposurePerTraderUsd: 205 }, 'test');
    await open('strong', 'SOL'); // $198.80: $6.20 left
    const r = await open('strong', 'ETH');
    expect(r.decision).toBe('reject');
    expect(r.reasons).toEqual(['the trader already has $198.80 of their $205 limit; the $6.20 left is below the minimum trade of $11']);
  });

  it('with the policy set to reject, a trade past the limit is rejected as before', async () => {
    await t.ctx.settings.update('risk', { maxExposurePerTraderUsd: 300, traderLimitPolicy: 'reject' }, 'test');
    await open('strong', 'SOL');
    const r = await open('strong', 'ETH');
    expect(r.decision).toBe('reject');
    expect(r.reasons.join(' ')).toMatch(/trader exposure would be \$3\d\d\.\d\d \(max \$300\)/);
  });

  it("an add is shrunk the same way, and a trader's own limit counts", async () => {
    await new TraderService(t.ctx).updateCopySettings(await traderId('strong'), { override: { maxExposureUsd: 300 } }, 'test');
    await open('strong', 'SOL', true, 'pos1', 1); // $198.80 = 1.42 SOL
    t.invo.post({ trader: 'strong', baseId: 'pos1', coin: 'SOL', long: true, lev: 5, entry: 140, size: 2 }); // the trader doubles it
    await cycle(t);
    const r = await last();
    expect(r.decision).toBe('accept');
    expect(r.notional!).toBeCloseTo(100.8, 6); // 0.72 SOL fills the $101.20 left
    expect(r.deviations[0]).toMatch(/so the trader's total stays at the \$300 limit/);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(2.14, 6);
  });

  it('a per-trader sizing override still takes precedence', async () => {
    await new TraderService(t.ctx).updateCopySettings(await traderId('weak'), { override: { sizingMode: 'fixed_usd', fixedUsd: 30 } }, 'test');
    const r = await open('weak', 'SOL');
    expect(r).toMatchObject({ decision: 'accept', mode: 'fixed_usd', pct: undefined });
    expect(r.notional).toBeCloseTo(29.4, 6); // $30 floored to SOL's 0.01 lot
    expect(await open('strong', 'ETH')).toMatchObject({ mode: 'tiered', pct: '20%', open: 1 });
  });

  it('the earlier modes are unchanged', async () => {
    await t.ctx.settings.update('trading', { sizingMode: 'pct_account', pctAccount: 10 }, 'test');
    const r = await open('strong', 'SOL');
    expect(r).toMatchObject({ decision: 'accept', mode: 'pct_account' });
    expect(r.notional).toBeCloseTo(99.4, 6); // 10% of $1000 equity, floored to the lot
  });
});
