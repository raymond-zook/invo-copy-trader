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
  const d = (await t.db.query(`SELECT decision, reasons, sizing FROM copy_decisions ORDER BY id DESC LIMIT 1`)).rows[0];
  const steps: any[] = d?.sizing?.steps ?? [];
  const get = (k: string) => steps.find(x => x.step === k);
  return {
    decision: d?.decision as string, reasons: d?.reasons as string[], mode: get('mode')?.value,
    pct: get('notional = free_cash × tier%/100')?.note as string | undefined, freeCash: get('free_cash')?.value as number | undefined,
    open: get('open_positions')?.value as number | undefined, winRate: get('trader_win_rate'), notional: d?.sizing?.notional as number | undefined,
  };
}
let seq = 0;
async function open(trader: string, coin: string, long = true) {
  t.invo.post({ trader, baseId: `b${++seq}`, coin, long, lev: 5, entry: t.market.mids[coin] });
  await cycle(t);
  return last();
}

beforeEach(async () => {
  t = await makeTestEnv();
  await follow(t, 'strong');
  await follow(t, 'weak');
  // the tiered defaults: 20% / 10% below 4 open copies, 15% from 4 open, win-rate threshold 85%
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
  it('20% / 10% of free cash for the first 4 open copies, then 15%', async () => {
    const a = await open('strong', 'SOL');
    expect(a).toMatchObject({ decision: 'accept', mode: 'tiered', pct: '20%', open: 0, freeCash: 1000 });
    expect(a.notional).toBeCloseTo(200, -1); // floored to SOL's 0.01 lot at $140
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(1.42, 6);

    const b = await open('weak', 'ETH');
    expect(b).toMatchObject({ decision: 'accept', pct: '10%', open: 1 });
    // free cash is what is NOT already used as margin (the first copy holds $200 / 5x = ~$40)
    expect(b.freeCash!).toBeLessThan(965);
    expect(b.freeCash!).toBeGreaterThan(955);
    expect(b.notional!).toBeCloseTo(b.freeCash! * 0.1, -1);

    expect(await open('strong', 'BTC')).toMatchObject({ decision: 'accept', pct: '20%', open: 2 });
    expect(await open('weak', 'DOGE')).toMatchObject({ decision: 'accept', pct: '10%', open: 3 });
    const e = await open('strong', 'SOL'); // 4 copies open now: the 15% tier
    expect(e).toMatchObject({ decision: 'accept', pct: '15%', open: 4 });
    expect(e.winRate).toMatchObject({ value: 90, note: 'at or above 85%' });
    expect(await open('weak', 'ETH')).toMatchObject({ decision: 'accept', pct: '15%', open: 5 });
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

  it('risk limits still apply on top', async () => {
    await t.ctx.settings.update('risk', { maxExposurePerTraderUsd: 300 }, 'test');
    expect(await open('strong', 'SOL')).toMatchObject({ decision: 'accept', pct: '20%' });
    const r = await open('strong', 'ETH'); // another ~$190 for the same trader would pass $300
    expect(r.decision).toBe('reject');
    expect(r.reasons.join(' ')).toMatch(/trader exposure would be/);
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
