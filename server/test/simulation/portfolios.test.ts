import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, paperSzi, signals } from '../helpers/flow.js';
import { checkUnpostedTrades } from '../../src/signals/unposted.js';
import { runCommand } from '../../src/worker/commands.js';

let t: TestEnv;
const traderId = async (u = 'trader1') => (await t.db.query(`SELECT id FROM traders WHERE invo_user_id=$1`, [u])).rows[0].id as string;
const choose = async (ids: string[] | null, u = 'trader1') => t.db.query(`UPDATE followed_traders SET copy_portfolio_ids=$2 WHERE trader_id=$1`, [await traderId(u), ids]);
const notes = async (kind: string) => (await t.db.query(`SELECT message FROM notifications WHERE kind=$1 ORDER BY id`, [kind])).rows.map(r => r.message as string);

beforeEach(async () => {
  t = await makeTestEnv();
  await follow(t, 'trader1');
  await setupTrading(t);
  await baseline(t);
});
afterEach(async () => { await t.close(); });

describe('copying only chosen portfolios', () => {
  it('copies trades in a chosen portfolio and skips the others, quietly', async () => {
    await choose(['pf-main']);
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main' });
    t.invo.post({ baseId: 'b2', coin: 'BTC', portfolio: 'pf-martingale', portfolioTitle: 'Martingale/dont mimic' });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
    expect(await paperSzi(t, 'BTC')).toBe(0);
    const s = await signals(t);
    expect(s.at(-1)).toMatchObject({ event_type: 'open', status: 'ignored', status_reason: 'portfolio "Martingale/dont mimic" is not one you chose to copy for this trader' });
    expect(await notes('trade_rejected')).toHaveLength(0); // skipping is the user's choice: no alert spam
  });

  it('a copy already open keeps being managed after its portfolio is deselected', async () => {
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main' });
    await cycle(t);
    await choose(['pf-other']);
    t.invo.closeInPlace('b1', 150);
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
    expect((await signals(t)).at(-1)).toMatchObject({ event_type: 'close', status: 'executed' });
  });

  it('a post that names no portfolio (deleted portfolio) is placed with /dex/trade', async () => {
    await choose(['pf-main']);
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main', showPortfolio: false });
    t.invo.post({ baseId: 'b2', coin: 'BTC', portfolio: 'pf-deleted', showPortfolio: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
    expect(await paperSzi(t, 'BTC')).toBe(0);
    expect((await signals(t)).at(-1)).toMatchObject({ status: 'ignored', status_reason: 'a portfolio (pf-deleted) is not one you chose to copy for this trader' });
    const sp = (await t.db.query(`SELECT base_id, portfolio_id FROM source_positions ORDER BY base_id`)).rows;
    expect(sp).toEqual([{ base_id: 'b1', portfolio_id: 'pf-main' }, { base_id: 'b2', portfolio_id: 'pf-deleted' }]);
  });

  it('when Invo cannot be asked which portfolio, the open waits and retries instead of guessing', async () => {
    await choose(['pf-main']);
    t.invo.failPaths.set('/dex/trade', 503);
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main', showPortfolio: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
    const s = (await t.db.query(`SELECT status, status_reason FROM signals ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(s.status).toBe('detected');
    expect(s.status_reason).toMatch(/asking Invo which portfolio/);
  });

  it('with no choice made, every portfolio is copied (unchanged behaviour)', async () => {
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-a' });
    t.invo.post({ baseId: 'b2', coin: 'BTC', portfolio: 'pf-b' });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
    expect(await paperSzi(t, 'BTC')).toBeGreaterThan(0);
  });

  it('lists the trader\'s portfolios with the current choice, and saves a new one', async () => {
    t.invo.portfolios = [
      { id: 'pf-main', ownerId: 'trader1', title: '  BUY LOW SELL HIGH ', openTrades: { count: 2, assets: ['ENA', 'ZETA'] }, closedPositions: 40, winRate: 70 },
      { id: 'pf-x', ownerId: 'someone-else', title: 'not theirs' },
    ];
    const id = await traderId();
    const r: any = await runCommand(t.ctx, 'trader_portfolios', { traderId: id }, 'test');
    expect(r.selected).toBeNull();
    expect(r.portfolios).toEqual([expect.objectContaining({ id: 'pf-main', title: 'BUY LOW SELL HIGH', openTrades: ['ENA', 'ZETA'], closedPositions: 40 })]);
    await choose(['pf-main']);
    expect(((await runCommand(t.ctx, 'trader_portfolios', { traderId: id }, 'test')) as any).selected).toEqual(['pf-main']);
  });
});

describe('alerts for trades that were never posted', () => {
  const T0 = new Date('2026-12-09T19:00:00Z');
  const at = (sec: number) => ({ graceSec: 90, now: () => new Date(T0.getTime() + sec * 1000) });
  const setAssets = (pf: string, assets: string[], title = 'BUY LOW SELL HIGH 😎') => {
    t.invo.portfolios = t.invo.portfolios.filter(p => p.id !== pf).concat({ id: pf, ownerId: 'trader1', title, openTrades: { count: assets.length, assets } });
  };

  it('first look is a baseline; a new unposted asset is reported once, after the grace period', async () => {
    setAssets('pf-main', ['BIGTIME']);
    expect((await checkUnpostedTrades(t.ctx, at(0))).alerts).toBe(0); // baseline: BIGTIME was already open
    setAssets('pf-main', ['BIGTIME', 'ENA']);
    expect((await checkUnpostedTrades(t.ctx, at(60))).alerts).toBe(0); // a post may still be on its way
    expect((await checkUnpostedTrades(t.ctx, at(160))).alerts).toBe(1);
    expect((await checkUnpostedTrades(t.ctx, at(220))).alerts).toBe(0); // only once
    expect(await notes('unposted_trade')).toEqual(['👀 @trader1 has a new ENA trade in "BUY LOW SELL HIGH 😎" that was never posted to the Invo feed, so it was not copied.']);
    // closed and opened again later without a post: reported again
    setAssets('pf-main', ['BIGTIME']);
    await checkUnpostedTrades(t.ctx, at(300));
    setAssets('pf-main', ['BIGTIME', 'ENA']);
    await checkUnpostedTrades(t.ctx, at(360));
    expect((await checkUnpostedTrades(t.ctx, at(460))).alerts).toBe(1);
  });

  it('a trade that was posted (even late) is not reported', async () => {
    setAssets('pf-main', []);
    await checkUnpostedTrades(t.ctx, at(0));
    setAssets('pf-main', ['SOL']);
    await checkUnpostedTrades(t.ctx, at(60)); // seen before the post arrived
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main' });
    await cycle(t);
    expect((await checkUnpostedTrades(t.ctx, at(200))).alerts).toBe(0);
    expect(await notes('unposted_trade')).toHaveLength(0);
  });

  it('portfolios not chosen for copying are not watched', async () => {
    await choose(['pf-main']);
    setAssets('pf-main', []);
    setAssets('pf-martingale', [], 'Martingale/dont mimic');
    await checkUnpostedTrades(t.ctx, at(0));
    setAssets('pf-martingale', ['BTC'], 'Martingale/dont mimic');
    await checkUnpostedTrades(t.ctx, at(60));
    expect((await checkUnpostedTrades(t.ctx, at(200))).alerts).toBe(0);
  });

  it('an Invo error keeps what was known and reports nothing new', async () => {
    setAssets('pf-main', ['BIGTIME']);
    await checkUnpostedTrades(t.ctx, at(0));
    t.invo.failPaths.set('/v1_0/portfolios/v2/get_users_portfolios', 500);
    expect(await checkUnpostedTrades(t.ctx, at(60))).toMatchObject({ alerts: 0, errors: 1 });
    t.invo.failPaths.clear();
    // still not a baseline after the error: a new asset is reported
    setAssets('pf-main', ['BIGTIME', 'ENA']);
    await checkUnpostedTrades(t.ctx, at(120));
    expect((await checkUnpostedTrades(t.ctx, at(220))).alerts).toBe(1);
  });
});
