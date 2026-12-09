import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, orders, paperSzi, signals } from '../helpers/flow.js';
import { checkUnpostedTrades } from '../../src/signals/unposted.js';
import { watchFollowedPortfolios } from '../../src/signals/portfolio-watch.js';
import { SignalProcessor } from '../../src/signals/processor.js';
import { TraderService } from '../../src/traders/service.js';
import { runCommand } from '../../src/worker/commands.js';

let t: TestEnv;
const traderId = async (u = 'trader1') => (await t.db.query(`SELECT id FROM traders WHERE invo_user_id=$1`, [u])).rows[0].id as string;
const copyOthers = async (on: boolean, u = 'trader1') => t.db.query(`UPDATE followed_traders SET copy_other_portfolios=$2 WHERE trader_id=$1`, [await traderId(u), on]);
const notes = async (kind: string) => (await t.db.query(`SELECT message FROM notifications WHERE kind=$1 ORDER BY id`, [kind])).rows.map(r => r.message as string);
const pf = (id: string, title: string, assets: string[] = [], count = assets.length, owner = 'trader1') =>
  ({ id, ownerId: owner, title, openTrades: { count, assets }, closedPositions: 10, winRate: 60 });
/** one pass of the followed-portfolio watcher, then process the signals it produced */
async function watch() { const r = await watchFollowedPortfolios(t.ctx); await new SignalProcessor(t.ctx).drain(); return r; }
const followPf = async (portfolioId: string) => runCommand(t.ctx, 'follow_portfolio', { traderId: await traderId(), portfolioId }, 'test') as Promise<any>;

beforeEach(async () => {
  t = await makeTestEnv();
  await follow(t, 'trader1');
  await setupTrading(t);
  await baseline(t);
  t.invo.portfolios = [pf('pf-main', 'BUY LOW SELL HIGH'), pf('pf-spicy', 'VERY SPICY'), pf('pf-martingale', 'Martingale/dont mimic')];
});
afterEach(async () => { await t.close(); });

describe('following a trader\'s portfolios', () => {
  it('copies trades the trader never posts; trades already open when followed are not copied', async () => {
    t.invo.invest({ baseId: 'old', coin: 'ETH', portfolio: 'pf-spicy', at: new Date(Date.now() - 9 * 86_400_000) });
    const r = await followPf('pf-spicy');
    expect(r).toMatchObject({ following: true, title: 'VERY SPICY', invoFollowStatus: 'ok' });
    expect(t.invo.followedPortfolios.has('pf-spicy')).toBe(true); // also followed on Invo
    expect(t.invo.calls.find(c => c.path === '/v1_0/portfolios/follow')?.body).toEqual({ objectId: 'pf-spicy' });
    await watch(); // first read: baseline
    expect(await paperSzi(t, 'ETH')).toBe(0);
    expect((await signals(t)).at(-1)).toMatchObject({ status: 'ignored', status_reason: 'already open when you followed this portfolio (baseline): not copied' });

    t.invo.invest({ baseId: 'n1', coin: 'SOL', portfolio: 'pf-spicy', long: false, lev: 3, entry: 140 }); // never posted
    await watch();
    expect(await paperSzi(t, 'SOL')).toBeLessThan(0);
    expect((await t.db.query(`SELECT origin, status, event_type FROM signals ORDER BY id DESC LIMIT 1`)).rows[0]).toEqual({ origin: 'portfolio', status: 'executed', event_type: 'open' });
    await watch(); // nothing changed: nothing new
    expect(await orders(t)).toHaveLength(1);

    t.invo.closeInvestment('n1', 130); // closed without a post either
    await watch();
    await new SignalProcessor(t.ctx).drain();
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('size changes of an unposted trade are copied', async () => {
    await followPf('pf-spicy');
    await watch();
    t.invo.invest({ baseId: 'n1', coin: 'SOL', portfolio: 'pf-spicy', size: 1 });
    await watch();
    const before = await paperSzi(t, 'SOL');
    t.invo.resizeInvestment('n1', 2);
    await watch();
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(before);
  });

  it('a trade that is both posted and in a followed portfolio is copied once', async () => {
    t.invo.portfolios.push(pf('pf-trader1', 'Main'));
    await followPf('pf-trader1');
    await watch();
    t.invo.post({ baseId: 'b1', coin: 'SOL' }); // posted, in the followed portfolio pf-trader1
    await cycle(t);
    await watch();
    await cycle(t);
    expect(await orders(t)).toHaveLength(1);
  });

  it('a trade opened after following but before the first read is still copied', async () => {
    await followPf('pf-spicy');
    t.invo.invest({ baseId: 'n1', coin: 'SOL', portfolio: 'pf-spicy', at: new Date(Date.now() + 1000) });
    await watch();
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
  });

  it('unfollowing a portfolio stops new copies, keeps managing open ones, and unfollows it on Invo', async () => {
    await followPf('pf-spicy');
    await watch();
    t.invo.invest({ baseId: 'n1', coin: 'SOL', portfolio: 'pf-spicy' });
    await watch();
    const r: any = await runCommand(t.ctx, 'unfollow_portfolio', { traderId: await traderId(), portfolioId: 'pf-spicy' }, 'test');
    expect(r).toMatchObject({ following: false, openCopies: 1 });
    expect(t.invo.followedPortfolios.has('pf-spicy')).toBe(false);
    t.invo.invest({ baseId: 'n2', coin: 'BTC', portfolio: 'pf-spicy' });
    await watch();
    expect(await paperSzi(t, 'BTC')).toBe(0);
    t.invo.closeInvestment('n1', 150); // the open copy still follows the exit (via the /dex/trade check)
    const { checkSourceExits } = await import('../../src/signals/source-exits.js');
    await checkSourceExits(t.ctx);
    await new SignalProcessor(t.ctx).drain();
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('only portfolios of a followed trader can be followed', async () => {
    t.invo.portfolios.push(pf('pf-other', 'not theirs', [], 0, 'someone-else'));
    await expect(followPf('pf-other')).rejects.toThrow(/does not list that portfolio/);
    await new TraderService(t.ctx).unfollow(await traderId(), 'manage_until_close', 'test');
    await expect(followPf('pf-main')).rejects.toThrow(/follow the trader/);
  });

  it('unfollowing the trader unfollows their portfolios', async () => {
    await followPf('pf-main');
    const r = await new TraderService(t.ctx).unfollow(await traderId(), 'manage_until_close', 'test');
    expect(r.results).toContain('stopped following portfolio "BUY LOW SELL HIGH"');
    expect((await t.db.query(`SELECT status FROM followed_portfolios WHERE portfolio_id='pf-main'`)).rows[0].status).toBe('unfollowed');
  });

  it('if Invo refuses the follow, the portfolio is still followed in the bot and the failure is shown', async () => {
    t.invo.failPaths.set('/v1_0/portfolios/follow', 500);
    expect(await followPf('pf-main')).toMatchObject({ following: true, invoFollowStatus: 'failed' });
    const list: any = await runCommand(t.ctx, 'trader_portfolios', { traderId: await traderId() }, 'test');
    expect(list.portfolios.find((p: any) => p.id === 'pf-main')).toMatchObject({ following: true, invoFollowStatus: 'failed' });
  });

  it('a failed read is reported and nothing is lost', async () => {
    await followPf('pf-spicy');
    await watch();
    t.invo.failPaths.set('/v1_0/investments/get_investments', 502);
    await expect(watchFollowedPortfolios(t.ctx)).rejects.toThrow(/reading followed portfolios failed/);
    t.invo.failPaths.clear();
    t.invo.invest({ baseId: 'n1', coin: 'SOL', portfolio: 'pf-spicy' });
    await watch();
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
  });
});

describe('which portfolios are copied', () => {
  it('with "copy other portfolios" off, only followed portfolios are copied, and skipped trades are quiet', async () => {
    await followPf('pf-main');
    await copyOthers(false);
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main' });
    t.invo.post({ baseId: 'b2', coin: 'BTC', portfolio: 'pf-martingale', portfolioTitle: 'Martingale/dont mimic' });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
    expect(await paperSzi(t, 'BTC')).toBe(0);
    expect((await signals(t)).at(-1)).toMatchObject({ event_type: 'open', status: 'ignored', status_reason: 'portfolio "Martingale/dont mimic" is not one you follow for this trader' });
    expect(await notes('trade_rejected')).toHaveLength(0);
  });

  it('by default, trades posted from any portfolio are copied', async () => {
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-a' });
    t.invo.post({ baseId: 'b2', coin: 'BTC', portfolio: 'pf-b' });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
    expect(await paperSzi(t, 'BTC')).toBeGreaterThan(0);
  });

  it('a copy already open keeps being managed when its portfolio stops being copied', async () => {
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main' });
    await cycle(t);
    await copyOthers(false);
    t.invo.closeInPlace('b1', 150);
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
    expect((await signals(t)).at(-1)).toMatchObject({ event_type: 'close', status: 'executed' });
  });

  it('a post that names no portfolio (deleted portfolio) is placed with /dex/trade', async () => {
    await followPf('pf-main');
    await copyOthers(false);
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main', showPortfolio: false });
    t.invo.post({ baseId: 'b2', coin: 'BTC', portfolio: 'pf-deleted', showPortfolio: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
    expect(await paperSzi(t, 'BTC')).toBe(0);
    expect((await signals(t)).at(-1)).toMatchObject({ status: 'ignored', status_reason: 'a portfolio (pf-deleted) is not one you follow for this trader' });
  });

  it('when Invo cannot be asked which portfolio, the open waits and retries instead of guessing', async () => {
    await copyOthers(false);
    t.invo.failPaths.set('/dex/trade', 503);
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main', showPortfolio: false });
    await cycle(t);
    const s = (await t.db.query(`SELECT status, status_reason FROM signals ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(s.status).toBe('detected');
    expect(s.status_reason).toMatch(/asking Invo which portfolio/);
  });

  it('lists the trader\'s portfolios with which are followed', async () => {
    t.invo.portfolios = [pf('pf-main', '  BUY LOW SELL HIGH ', ['ENA', 'ZETA', 'BIGTIME'], 4), pf('pf-x', 'not theirs', [], 0, 'someone-else')];
    await followPf('pf-main');
    const r: any = await runCommand(t.ctx, 'trader_portfolios', { traderId: await traderId() }, 'test');
    expect(r).toMatchObject({ followingTrader: true, copyOtherPortfolios: true, missing: [] });
    expect(r.portfolios).toEqual([expect.objectContaining({ id: 'pf-main', title: 'BUY LOW SELL HIGH', openTrades: ['ENA', 'ZETA', 'BIGTIME'], openCount: 4, following: true, invoFollowStatus: 'ok' })]);
  });
});

describe('alerts for trades that were never posted (portfolios not followed)', () => {
  const T0 = Date.now();
  const at = (sec: number) => ({ graceSec: 90, now: () => new Date(T0 + sec * 1000) });
  const setPf = (id: string, title: string, assets: string[], count = assets.length) => {
    t.invo.portfolios = t.invo.portfolios.filter(p => p.id !== id).concat(pf(id, title, assets, count));
  };

  it('a new unposted trade is reported once, with its details, after the grace period', async () => {
    setPf('pf-spicy', 'VERY SPICY', ['BTC'], 1);
    t.invo.invest({ baseId: 'btc', coin: 'BTC', portfolio: 'pf-spicy', at: new Date(T0 - 86_400_000) });
    expect((await checkUnpostedTrades(t.ctx, at(0))).alerts).toBe(0); // baseline
    t.invo.invest({ baseId: 'paxg', coin: 'PAXG', portfolio: 'pf-spicy', long: true, lev: 10, entry: 3627.85, at: new Date(T0 + 30_000) });
    setPf('pf-spicy', 'VERY SPICY', ['BTC', 'PAXG'], 2);
    expect((await checkUnpostedTrades(t.ctx, at(60))).alerts).toBe(0); // its post may still be on its way
    expect((await checkUnpostedTrades(t.ctx, at(160))).alerts).toBe(1);
    expect((await checkUnpostedTrades(t.ctx, at(220))).alerts).toBe(0);
    expect(await notes('unposted_trade')).toEqual(['👀 @trader1 opened a PAXG long (10x, entry 3,627.85) in "VERY SPICY" without posting it to the Invo feed, so it was not copied. Follow that portfolio on the trader\'s page to copy trades like this.']);
  });

  it('an OLD trade that only became visible in Invo\'s three-asset summary is not reported', async () => {
    const old = new Date(T0 - 9 * 86_400_000);
    for (const [b, c] of [['eth', 'ETH'], ['btc', 'BTC'], ['hype', 'HYPE'], ['paxg', 'PAXG']]) t.invo.invest({ baseId: b, coin: c, portfolio: 'pf-spicy', at: old });
    setPf('pf-spicy', 'VERY SPICY', ['ETH', 'BTC', 'HYPE'], 4);
    await checkUnpostedTrades(t.ctx, at(0));
    t.invo.closeInvestment('eth');
    setPf('pf-spicy', 'VERY SPICY', ['BTC', 'HYPE', 'PAXG'], 3); // PAXG shows up: ETH closed
    await checkUnpostedTrades(t.ctx, at(60));
    expect((await checkUnpostedTrades(t.ctx, at(200))).alerts).toBe(0);
  });

  it('a trade that was posted (even late) is not reported', async () => {
    setPf('pf-main', 'Main', [], 0);
    await checkUnpostedTrades(t.ctx, at(0));
    t.invo.post({ baseId: 'b1', coin: 'SOL', portfolio: 'pf-main', at: new Date(T0 + 30_000) });
    setPf('pf-main', 'Main', ['SOL'], 1);
    await checkUnpostedTrades(t.ctx, at(60)); // seen before the post was processed
    await cycle(t);
    expect((await checkUnpostedTrades(t.ctx, at(200))).alerts).toBe(0);
  });

  it('followed portfolios are not reported (they are copied), nor are traders whose other portfolios are not copied', async () => {
    await followPf('pf-spicy');
    setPf('pf-spicy', 'VERY SPICY', [], 0);
    setPf('pf-main', 'Main', [], 0);
    await checkUnpostedTrades(t.ctx, at(0));
    t.invo.invest({ baseId: 'n1', coin: 'SOL', portfolio: 'pf-spicy', at: new Date(T0 + 30_000) });
    setPf('pf-spicy', 'VERY SPICY', ['SOL'], 1);
    expect((await checkUnpostedTrades(t.ctx, at(200))).alerts).toBe(0);
    await copyOthers(false);
    t.invo.invest({ baseId: 'n2', coin: 'BTC', portfolio: 'pf-main', at: new Date(T0 + 230_000) });
    setPf('pf-main', 'Main', ['BTC'], 1);
    await checkUnpostedTrades(t.ctx, at(260));
    expect((await checkUnpostedTrades(t.ctx, at(400))).alerts).toBe(0);
  });

  it('an Invo error keeps what was known, and the next check covers the gap', async () => {
    setPf('pf-main', 'Main', [], 0);
    await checkUnpostedTrades(t.ctx, at(0));
    t.invo.failPaths.set('/v1_0/portfolios/v2/get_users_portfolios', 500);
    expect(await checkUnpostedTrades(t.ctx, at(60))).toMatchObject({ alerts: 0, errors: 1 });
    t.invo.failPaths.clear();
    t.invo.invest({ baseId: 'n1', coin: 'ENA', portfolio: 'pf-main', at: new Date(T0 + 50_000) });
    setPf('pf-main', 'Main', ['ENA'], 1);
    await checkUnpostedTrades(t.ctx, at(120));
    expect((await checkUnpostedTrades(t.ctx, at(240))).alerts).toBe(1);
  });
});
