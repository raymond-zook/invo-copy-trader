import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, follow, orders, paperSzi } from '../helpers/flow.js';
import { READS_PER_MINUTE, watchFollowedPortfolios } from '../../src/signals/portfolio-watch.js';
import { SignalProcessor } from '../../src/signals/processor.js';
import { TraderService } from '../../src/traders/service.js';
import { autoImportInvoPortfolios } from '../../src/traders/invo-import.js';
import { runCommand } from '../../src/worker/commands.js';

let t: TestEnv;
const MIN = 60_000;
const DAY = 86_400_000;
const later = (ms: number) => { t.clock.now = new Date(t.clock.now.getTime() + ms); };
const discovery = (patch: Record<string, unknown>) => t.ctx.settings.update('discovery', patch, 'test');
const traderId = async (u: string) => (await t.db.query(`SELECT id FROM traders WHERE invo_user_id=$1`, [u])).rows[0].id as string;
const traders = async () => (await t.db.query(
  `SELECT t.username, f.source, f.status, f.invo_follow_status, f.copy_other_portfolios FROM followed_traders f JOIN traders t ON t.id=f.trader_id ORDER BY t.username`)).rows;
const portfolios = async () => (await t.db.query(
  `SELECT portfolio_id, status, source, portfolio_type, invo_follow_status FROM followed_portfolios ORDER BY portfolio_id`)).rows;
const notes = async (kind: string) => (await t.db.query(`SELECT message FROM notifications WHERE kind=$1 ORDER BY id`, [kind])).rows.map(r => r.message as string);
const calls = (path: string) => t.invo.calls.filter(c => c.path === path);
const liveReads = () => t.invo.calls.filter(c => /^\/dex\/portfolio\/position\/[^/]+\/list$/.test(c.path));
/** one pass of the followed-portfolio watcher, then process the signals it produced */
async function watch() { const r = await watchFollowedPortfolios(t.ctx); await new SignalProcessor(t.ctx).drain(); return r; }
const followPf = async (portfolioId: string, owner = 'trader1') =>
  runCommand(t.ctx, 'follow_portfolio', { traderId: await traderId(owner), portfolioId }, 'test') as Promise<any>;
const sourceRow = async (baseId: string) => (await t.db.query(
  `SELECT coin, direction, leverage::float AS leverage, entry_price::float AS entry, last_size::float AS size, status, base_short_id FROM source_positions WHERE base_id=$1`, [baseId])).rows[0];

beforeEach(async () => {
  t = await makeTestEnv();
  t.invo.identityUsers = true;
  await setupTrading(t);
  await baseline(t);
});
afterEach(async () => { await t.close(); });

describe('auto-import of the portfolios you watch on Invo', () => {
  it('is off by default', async () => {
    t.invo.watch({ id: 'pf-live', title: 'Live Portfolio', owner: 'eie', type: 'live' });
    expect((await t.ctx.settings.getAll()).discovery.autoImportInvoPortfolios).toBe(false);
    expect(await autoImportInvoPortfolios(t.ctx)).toBeNull();
    expect(await portfolios()).toEqual([]);
  });

  it('follows each watched portfolio, and its owner for followed portfolios only, without any Invo follow call; one alert', async () => {
    await follow(t, 'ka5h'); // already followed here
    const before = (await notes('trader_followed')).length;
    t.invo.watch({ id: 'pf-main', title: 'Main Port', owner: 'ka5h', followsOwner: true }, new Date(Date.now() - 4000));
    t.invo.watch({ id: 'pf-bob', title: 'Bob trades', owner: 'bob', followsOwner: true }, new Date(Date.now() - 3000)); // followed on Invo, not here
    t.invo.watch({ id: 'pf-crypto', title: 'CRYPTO', owner: 'cg' }, new Date(Date.now() - 2000));
    t.invo.watch({ id: 'pf-live', title: 'Live Portfolio', owner: 'eie', type: 'live' }, new Date(Date.now() - 1000));
    await discovery({ autoImportInvoPortfolios: true });
    const followCalls = calls('/v1_0/users/follow').length; // ka5h's manual follow above

    const r = await autoImportInvoPortfolios(t.ctx);
    expect(r).toMatchObject({ failed: [], alreadyFollowing: 0, deferred: 0, unsupported: [] });
    expect(r!.imported.map(i => `${i.username}/${i.title}/${i.type}/${i.newTrader}`)).toEqual([
      'eie/Live Portfolio/live/true', 'cg/CRYPTO/paper/true', 'bob/Bob trades/paper/true', 'ka5h/Main Port/paper/false',
    ]);
    expect(await traders()).toEqual([
      { username: 'bob', source: 'invo', status: 'active', invo_follow_status: 'ok', copy_other_portfolios: false },
      { username: 'cg', source: 'invo', status: 'active', invo_follow_status: 'not_required', copy_other_portfolios: false },
      { username: 'eie', source: 'invo', status: 'active', invo_follow_status: 'not_required', copy_other_portfolios: false },
      { username: 'ka5h', source: 'manual', status: 'active', invo_follow_status: 'ok', copy_other_portfolios: true }, // unchanged
    ]);
    expect(await portfolios()).toEqual([
      { portfolio_id: 'pf-bob', status: 'active', source: 'invo', portfolio_type: 'paper', invo_follow_status: 'ok' },
      { portfolio_id: 'pf-crypto', status: 'active', source: 'invo', portfolio_type: 'paper', invo_follow_status: 'ok' },
      { portfolio_id: 'pf-live', status: 'active', source: 'invo', portfolio_type: 'live', invo_follow_status: 'ok' },
      { portfolio_id: 'pf-main', status: 'active', source: 'invo', portfolio_type: 'paper', invo_follow_status: 'ok' },
    ]);
    // all of them are already followed on Invo by you: the bot follows nobody there
    expect(calls('/v1_0/users/follow')).toHaveLength(followCalls);
    expect(calls('/v1_0/portfolios/follow')).toEqual([]);
    const alerts = (await notes('trader_followed')).slice(before);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Imported 4 portfolios you watch on Invo: @eie "Live Portfolio" (live), @cg "CRYPTO", @bob "Bob trades", @ka5h "Main Port".');
    expect(alerts[0]).toContain('trades already open in them are not copied');
    expect(alerts[0]).toContain('Also followed @eie, @cg, @bob: only the portfolios you follow are copied for them.');

    later(9 * MIN);
    expect(await autoImportInvoPortfolios(t.ctx)).toBeNull(); // the default interval is 10 minutes
    later(2 * MIN);
    expect(await autoImportInvoPortfolios(t.ctx)).toMatchObject({ imported: [], alreadyFollowing: 4 });
  });

  it('skips blacklisted owners and portfolios or owners you unfollowed here; lists types it cannot read', async () => {
    const ts = new TraderService(t.ctx);
    await follow(t, 'carol');
    await ts.blacklist(await traderId('carol'), 'no', 'test');
    await follow(t, 'dave');
    t.invo.portfolios = [{ id: 'pf-d', ownerId: 'dave', title: 'D', type: 'paper' }];
    await followPf('pf-d', 'dave');
    await discovery({ neverUnfollowOnInvo: true });
    await runCommand(t.ctx, 'unfollow_portfolio', { traderId: await traderId('dave'), portfolioId: 'pf-d' }, 'test'); // Invo follow kept
    await follow(t, 'erin');
    await ts.unfollow(await traderId('erin'), 'manage_until_close', 'test'); // Invo follow kept
    t.invo.watch({ id: 'pf-c', title: 'C', owner: 'carol' }, new Date(Date.now() - 4000));
    t.invo.watch({ id: 'pf-d', title: 'D', owner: 'dave', followsOwner: true }, new Date(Date.now() - 3000));
    t.invo.watch({ id: 'pf-e', title: 'E', owner: 'erin', followsOwner: true }, new Date(Date.now() - 2000));
    t.invo.watch({ id: 'pf-f', title: 'F', owner: 'frank', type: 'fund' }, new Date(Date.now() - 1000));
    await discovery({ autoImportInvoPortfolios: true });
    expect(await autoImportInvoPortfolios(t.ctx)).toMatchObject({
      imported: [], skippedBlacklisted: 1, skippedUnfollowed: 2, unsupported: ['@frank "F" (fund)'],
    });
    expect((await portfolios()).map(p => `${p.portfolio_id}:${p.status}`)).toEqual(['pf-d:unfollowed']);
  });

  it('imports again a portfolio the bot unfollowed on Invo, once you watch it there again', async () => {
    await follow(t, 'gina');
    t.invo.portfolios = [{ id: 'pf-g', ownerId: 'gina', title: 'G', type: 'paper' }];
    await followPf('pf-g', 'gina');
    await runCommand(t.ctx, 'unfollow_portfolio', { traderId: await traderId('gina'), portfolioId: 'pf-g' }, 'test'); // bot unfollows on Invo
    expect((await portfolios())[0]).toMatchObject({ status: 'unfollowed', invo_follow_status: 'not_required' });
    t.invo.watch({ id: 'pf-g', title: 'G', owner: 'gina', followsOwner: true });
    await discovery({ autoImportInvoPortfolios: true });
    expect((await autoImportInvoPortfolios(t.ctx))!.imported.map(i => i.title)).toEqual(['G']);
    expect((await portfolios())[0]).toMatchObject({ status: 'active', source: 'invo', invo_follow_status: 'ok' });
  });

  it('reads the whole watch list page by page, and imports at most 25 per run', async () => {
    const t0 = Date.now() - 3600_000;
    for (let i = 0; i < 30; i++) t.invo.watch({ id: `pf-${i}`, title: `P${i}`, owner: `owner${i}` }, new Date(t0 + i * 2000));
    await discovery({ autoImportInvoPortfolios: true });
    const r = await autoImportInvoPortfolios(t.ctx);
    expect(r).toMatchObject({ deferred: 5 });
    expect(r!.imported).toHaveLength(25);
    const pages = calls('/v1_0/portfolios/get_users_followed_portfolios').map(c => c.body.params.sinceTimestamp);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toBe(0);
    expect(pages[1]).toBe(Math.floor((t0 + 10 * 2000) / 1000)); // the 20th newest, in whole seconds
    expect((await autoImportInvoPortfolios(t.ctx, true))!.imported).toHaveLength(5);
    expect(await portfolios()).toHaveLength(30);
  });
});

describe('live portfolios', () => {
  beforeEach(async () => {
    await follow(t, 'trader1');
    t.invo.portfolios = [{ id: 'pf-live', ownerId: 'trader1', title: 'Live Portfolio', type: 'live' }];
  });

  it('a watched live portfolio is imported and copied: open positions at import are not, new ones are, closes follow', async () => {
    t.invo.liveOpen({ portfolio: 'pf-live', owner: 'eie', id: 'old1', coin: 'ETH', side: 'short', at: new Date(Date.now() - DAY) });
    t.invo.liveOpen({ portfolio: 'pf-live', owner: 'eie', id: 'old2', coin: 'DOGE', side: 'short', at: new Date(Date.now() - DAY) });
    t.invo.watch({ id: 'pf-live', title: 'Live Portfolio', owner: 'eie', type: 'live' });
    await discovery({ autoImportInvoPortfolios: true });
    await autoImportInvoPortfolios(t.ctx);
    await watch(); // first read: baseline
    expect(await paperSzi(t, 'ETH')).toBe(0);
    expect(await paperSzi(t, 'DOGE')).toBe(0);
    expect(await orders(t)).toHaveLength(0);

    t.invo.liveOpen({ portfolio: 'pf-live', owner: 'eie', id: 'p1', coin: 'BTC', side: 'short', lev: 20, entry: 100000, size: 0.01 });
    await watch();
    expect(await paperSzi(t, 'BTC')).toBeLessThan(0);
    expect(await sourceRow('live:p1')).toEqual({ coin: 'BTC', direction: 'short', leverage: 20, entry: 100000, size: 0.01, status: 'open', base_short_id: null });
    expect((await t.db.query(`SELECT origin, status, event_type, verified FROM signals ORDER BY id DESC LIMIT 1`)).rows[0])
      .toEqual({ origin: 'portfolio', status: 'executed', event_type: 'open', verified: true });

    t.invo.liveClose('p1', 99000);
    await watch();
    expect(await paperSzi(t, 'BTC')).toBe(0);
    expect((await t.db.query(`SELECT source_closing_price::float AS px, status FROM signals WHERE source_event_key='close:live:p1'`)).rows[0]).toEqual({ px: 99000, status: 'executed' });
    expect(await sourceRow('live:p1')).toMatchObject({ status: 'closed' });
  });

  it('a live portfolio followed on the trader page is read from the live list, one request, as Invo\'s app asks', async () => {
    t.invo.liveOpen({ portfolio: 'pf-live', id: 'old', coin: 'ETH', at: new Date(Date.now() - DAY) });
    expect(await followPf('pf-live')).toMatchObject({ following: true, type: 'live', invoFollowStatus: 'ok' });
    expect((await portfolios())[0]).toMatchObject({ portfolio_type: 'live', source: 'manual' });
    await watch();
    expect(liveReads().map(c => c.query)).toEqual(['?isOpen=true&limit=100']);
    expect(calls('/v1_0/investments/get_investments')).toEqual([]);
    expect((await t.db.query(`SELECT status_reason FROM signals ORDER BY id DESC LIMIT 1`)).rows[0].status_reason)
      .toBe('already open when you followed this portfolio (baseline): not copied');

    t.invo.liveOpen({ portfolio: 'pf-live', id: 'p1', coin: 'SOL', side: 'long', lev: 3, size: 2 });
    await watch();
    await watch(); // nothing changed: nothing new
    expect(await orders(t)).toHaveLength(1);
    expect(await paperSzi(t, 'SOL')).toBeGreaterThan(0);
  });

  it('size changes of a live position are copied as increases and reductions', async () => {
    await followPf('pf-live');
    await watch();
    t.invo.liveOpen({ portfolio: 'pf-live', id: 'p1', coin: 'SOL', size: 1 });
    await watch();
    const s1 = await paperSzi(t, 'SOL');
    t.invo.liveResize('p1', 2);
    await watch();
    const s2 = await paperSzi(t, 'SOL');
    expect(s2).toBeGreaterThan(s1);
    await watch(); // the same size again: no second increase
    expect(await paperSzi(t, 'SOL')).toBe(s2);
    t.invo.liveResize('p1', 1);
    await watch();
    expect(await paperSzi(t, 'SOL')).toBeLessThan(s2);
    expect((await t.db.query(`SELECT event_type FROM signals WHERE source_base_id='live:p1' ORDER BY id`)).rows.map(r => r.event_type))
      .toEqual(['open', 'increase', 'reduce']);
  });

  it('no close is inferred from a list Invo is still syncing', async () => {
    await followPf('pf-live');
    await watch();
    t.invo.liveOpen({ portfolio: 'pf-live', id: 'p1', coin: 'SOL' });
    await watch();
    const held = await paperSzi(t, 'SOL');
    t.invo.liveSync = 'syncing';
    t.invo.liveClose('p1', 150);
    await watch();
    expect(await paperSzi(t, 'SOL')).toBe(held);
    expect(t.invo.calls.filter(c => c.path === '/dex/portfolio/position/pf-live/p1')).toEqual([]);
    t.invo.liveSync = 'ready';
    await watch();
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('a copied position Invo no longer has at all is reported once and its copy left open', async () => {
    await followPf('pf-live');
    await watch();
    t.invo.liveOpen({ portfolio: 'pf-live', id: 'p1', coin: 'SOL' });
    await watch();
    const held = await paperSzi(t, 'SOL');
    t.invo.liveForget('p1');
    await watch();
    await watch();
    expect(await paperSzi(t, 'SOL')).toBe(held);
    const missing = (await t.db.query(`SELECT message FROM system_events WHERE kind='live_position_missing'`)).rows;
    expect(missing).toHaveLength(1);
    expect(missing[0].message).toContain('Its copy was left open');
    expect(await notes('api_failure')).toHaveLength(1);
  });

  it('a live position without a side is not traded', async () => {
    await followPf('pf-live');
    await watch();
    const pos = t.invo.liveOpen({ portfolio: 'pf-live', id: 'p1', coin: 'SOL' });
    (pos as any).side = 'flat';
    await watch();
    expect(await orders(t)).toHaveLength(0);
  });

  it('a portfolio followed before types were stored is looked up once, then read as live', async () => {
    await followPf('pf-live');
    await t.db.query(`UPDATE followed_portfolios SET portfolio_type=NULL`);
    const lookups = calls('/v1_0/portfolios/v2/get_users_portfolios').length;
    await watch();
    expect((await portfolios())[0].portfolio_type).toBe('live');
    expect(liveReads()).toHaveLength(1);
    await watch();
    expect(calls('/v1_0/portfolios/v2/get_users_portfolios').length - lookups).toBe(1);
    expect(liveReads()).toHaveLength(2);
  });
});

describe('pacing of portfolio reads', () => {
  it(`reads at most ${READS_PER_MINUTE.paper} paper and ${READS_PER_MINUTE.live} live portfolios per minute of watch interval, longest unread first; a 429 stops that kind for the round`, async () => {
    await t.ctx.settings.update('execution', { portfolioWatchIntervalSec: 5 }, 'test'); // 5 paper and 6 live per round
    await follow(t, 'trader1');
    const id = await traderId('trader1');
    for (let i = 0; i < 8; i++) {
      await t.db.query(`INSERT INTO followed_portfolios(portfolio_id, trader_id, title, status, followed_at, invo_follow_status, portfolio_type)
        VALUES ($1,$2,$3,'active',now(),'ok','live')`, [`pf-l${i}`, id, `L${i}`]);
    }
    for (let i = 0; i < 7; i++) {
      await t.db.query(`INSERT INTO followed_portfolios(portfolio_id, trader_id, title, status, followed_at, invo_follow_status, portfolio_type)
        VALUES ($1,$2,$3,'active',now(),'ok','paper')`, [`pf-p${i}`, id, `P${i}`]);
    }
    const paperReads = () => calls('/v1_0/investments/get_investments').length;

    expect(await watch()).toMatchObject({ portfolios: 15, read: 11, errors: 0 });
    expect(liveReads()).toHaveLength(6);
    expect(paperReads()).toBe(5);
    await watch(); // the ones not read yet come first
    const unread = (await t.db.query(`SELECT portfolio_id FROM followed_portfolios WHERE last_watched_at IS NULL`)).rows;
    expect(unread).toEqual([]);

    for (let i = 0; i < 8; i++) t.invo.failPaths.set(`/dex/portfolio/position/pf-l${i}/list`, 429);
    const [l0, p0] = [liveReads().length, paperReads()];
    const r = await watchFollowedPortfolios(t.ctx); // not every read failed: no error is thrown
    expect(r).toMatchObject({ read: 5, errors: 1 });
    expect(liveReads().length - l0).toBe(1);
    expect(paperReads() - p0).toBe(5);
    expect((await t.db.query(`SELECT message FROM system_events WHERE kind='portfolio_watch_failed' ORDER BY id DESC LIMIT 1`)).rows[0].message).toContain('429');
  });
});
