import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, type TestEnv } from '../helpers/harness.js';
import { follow } from '../helpers/flow.js';
import { TraderService } from '../../src/traders/service.js';
import { autoImportInvoFollows } from '../../src/traders/invo-import.js';

let t: TestEnv;
beforeEach(async () => {
  t = await makeTestEnv();
  t.invo.identityUsers = false;
  t.invo.users = [{ id: 'id-a', username: 'alice' }, { id: 'id-b', username: 'bob' }, { id: 'id-c', username: 'carol' }];
  t.invo.invoFollowing = [...t.invo.users];
});
afterEach(async () => { await t.close(); });

const MIN = 60_000;
const later = (ms: number) => { t.clock.now = new Date(t.clock.now.getTime() + ms); };
const followed = async () => (await t.db.query(
  `SELECT t.username, f.source, f.status, f.invo_follow_status FROM followed_traders f JOIN traders t ON t.id=f.trader_id ORDER BY t.username`)).rows;
const invoCalls = (path: string) => t.invo.calls.filter(c => c.path === path).map(c => c.body?.objectId);
const traderId = async (invoId: string) => (await t.db.query(`SELECT id FROM traders WHERE invo_user_id=$1`, [invoId])).rows[0].id as string;
const discovery = (patch: Record<string, unknown>) => t.ctx.settings.update('discovery', patch, 'test');

describe('auto-import of the traders you follow on Invo', () => {
  it('is off by default', async () => {
    expect((await t.ctx.settings.getAll()).discovery).toMatchObject({ autoImportInvoFollows: false, invoImportIntervalMinutes: 10, neverUnfollowOnInvo: false });
    expect(await autoImportInvoFollows(t.ctx)).toBeNull();
    expect(await followed()).toEqual([]);
  });

  it('when on, follows everyone the Invo account follows, without re-following them on Invo, then waits for the interval', async () => {
    await discovery({ autoImportInvoFollows: true });
    const r = await autoImportInvoFollows(t.ctx);
    expect(r).toMatchObject({ imported: ['alice', 'bob', 'carol'], failed: [] });
    expect(await followed()).toEqual(['alice', 'bob', 'carol'].map(username => ({ username, source: 'invo', status: 'active', invo_follow_status: 'ok' })));
    expect(invoCalls('/v1_0/users/follow')).toEqual([]); // already followed on Invo
    const alerts = (await t.db.query(`SELECT message FROM notifications WHERE kind='trader_followed'`)).rows.map(r => r.message);
    expect(alerts).toHaveLength(3);
    expect(alerts[0]).toContain('(auto-imported: you follow them on Invo)');

    t.invo.invoFollowing.push({ id: 'id-d', username: 'dave' });
    t.invo.users.push({ id: 'id-d', username: 'dave' });
    later(9 * MIN);
    expect(await autoImportInvoFollows(t.ctx)).toBeNull(); // not due yet
    later(2 * MIN);
    expect(await autoImportInvoFollows(t.ctx)).toMatchObject({ imported: ['dave'] });
    expect((await followed()).map(f => f.username)).toEqual(['alice', 'bob', 'carol', 'dave']);
  });

  it('never re-follows blacklisted traders or traders you unfollowed here; re-imports one you followed on Invo again', async () => {
    const ts = new TraderService(t.ctx);
    await follow(t, 'id-a'); await follow(t, 'id-b'); await follow(t, 'id-c');
    await ts.unfollow(await traderId('id-a'), 'manage_until_close', 'test'); // bot unfollows on Invo (no copies): not_required
    await ts.blacklist(await traderId('id-b'), 'no', 'test');
    await discovery({ neverUnfollowOnInvo: true });
    await ts.unfollow(await traderId('id-c'), 'manage_until_close', 'test'); // Invo follow kept
    // alice is followed on Invo again by you; bob and carol are still followed on Invo
    await discovery({ autoImportInvoFollows: true });
    const r = await autoImportInvoFollows(t.ctx, true);
    expect(r).toMatchObject({ imported: ['alice'], skippedBlacklisted: 1, skippedUnfollowed: 1 });
    expect(await followed()).toEqual([
      { username: 'alice', source: 'invo', status: 'active', invo_follow_status: 'ok' },
      { username: 'bob', source: 'manual', status: 'unfollowed', invo_follow_status: 'not_required' }, // blacklisted before the option was on
      { username: 'carol', source: 'manual', status: 'unfollowed', invo_follow_status: 'kept' },
    ]);
  });

  it('imports at most 25 per run; the rest on the next run', async () => {
    t.invo.users = Array.from({ length: 30 }, (_, i) => ({ id: `id-${i}`, username: `u${String(i).padStart(2, '0')}` }));
    t.invo.invoFollowing = [...t.invo.users];
    await discovery({ autoImportInvoFollows: true });
    expect(await autoImportInvoFollows(t.ctx)).toMatchObject({ deferred: 5 });
    expect((await autoImportInvoFollows(t.ctx, true))!.imported).toHaveLength(5);
    expect(await followed()).toHaveLength(30);
  });
});

describe('never unfollow on Invo', () => {
  it('off (default): unfollowing here also unfollows on Invo once no copies are open', async () => {
    await follow(t, 'id-a');
    await new TraderService(t.ctx).unfollow(await traderId('id-a'), 'manage_until_close', 'test');
    expect(invoCalls('/v1_0/users/unfollow')).toEqual(['id-a']);
    expect((await followed())[0]).toMatchObject({ status: 'unfollowed', invo_follow_status: 'not_required' });
  });

  it('on: the trader and their portfolios stay followed on Invo, also after the option is switched off again', async () => {
    const ts = new TraderService(t.ctx);
    await follow(t, 'id-a');
    t.invo.portfolios = [{ id: 'pf-1', title: 'Main', ownerId: 'id-a' }];
    const id = await traderId('id-a');
    await t.db.query(`INSERT INTO followed_portfolios(portfolio_id, trader_id, title, status, followed_at, invo_follow_status) VALUES ('pf-1',$1,'Main','active',now(),'ok')`, [id]);
    await discovery({ neverUnfollowOnInvo: true });
    const r = await ts.unfollow(id, 'manage_until_close', 'test');
    expect(r.results.join(' ')).toContain('stopped following portfolio "Main"');
    expect(invoCalls('/v1_0/users/unfollow')).toEqual([]);
    expect(invoCalls('/v1_0/portfolios/unfollow')).toEqual([]);
    expect((await followed())[0]).toMatchObject({ status: 'unfollowed', invo_follow_status: 'kept' });
    expect((await t.db.query(`SELECT status, invo_follow_status FROM followed_portfolios`)).rows[0]).toEqual({ status: 'unfollowed', invo_follow_status: 'kept' });

    await discovery({ neverUnfollowOnInvo: false });
    expect(await ts.maybeInvoUnfollow(id)).toBe(false); // what was kept stays kept
    expect(invoCalls('/v1_0/users/unfollow')).toEqual([]);

    // following again here needs no new Invo follow
    const before = invoCalls('/v1_0/users/follow').length;
    await follow(t, 'id-a');
    expect(invoCalls('/v1_0/users/follow')).toHaveLength(before);
    expect((await followed())[0]).toMatchObject({ status: 'active', invo_follow_status: 'ok' });
  });

  it('on: a trader unfollowed earlier whose Invo unfollow was still waiting (open copies) is not unfollowed on Invo', async () => {
    await follow(t, 'id-a');
    const id = await traderId('id-a');
    await t.db.query(`UPDATE followed_traders SET status='unfollowed' WHERE trader_id=$1`, [id]); // waiting: invo_follow_status 'ok'
    await discovery({ neverUnfollowOnInvo: true });
    expect(await new TraderService(t.ctx).maybeInvoUnfollow(id)).toBe(false);
    expect(invoCalls('/v1_0/users/unfollow')).toEqual([]);
  });
});
