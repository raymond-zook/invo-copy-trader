import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, type TestEnv } from '../helpers/harness.js';
import { migrate } from '../../src/db/migrate.js';
import { SettingsValidationError } from '../../src/settings/service.js';
import { follow } from '../helpers/flow.js';
import { DiscoveryService } from '../../src/discovery/service.js';
import { TraderService } from '../../src/traders/service.js';

let t: TestEnv;
beforeEach(async () => { t = await makeTestEnv(); });
afterEach(async () => { await t.close(); });

describe('database persistence', () => {
  it('migrations are idempotent', async () => {
    expect(await migrate(t.db)).toEqual([]);
  });
  it('settings persist, validate (backend) and are audited', async () => {
    await t.ctx.settings.update('risk', { maxDailyLossUsd: 42 }, 'tester');
    expect((await t.ctx.settings.getAll()).risk.maxDailyLossUsd).toBe(42);
    await expect(t.ctx.settings.update('risk', { maxDrawdownPct: 500 } as any, 'tester')).rejects.toBeInstanceOf(SettingsValidationError);
    await expect(t.ctx.settings.update('trading', { mode: 'live' }, 'tester')).rejects.toThrow(/liveConfirmed/);
    expect((await t.db.query(`SELECT * FROM audit_log WHERE action='settings.update'`)).rows).toHaveLength(1);
  });
  it('credentials are encrypted at rest and never stored in plaintext', async () => {
    const secret = '0x' + 'cd'.repeat(32);
    await t.ctx.creds.set('hl_agent_key', secret);
    const raw = (await t.db.query(`SELECT * FROM authentication_credentials`)).rows[0];
    expect(raw.ciphertext.toString('hex')).not.toContain('cdcdcdcd');
    expect(JSON.stringify(raw)).not.toContain(secret);
    expect(await t.ctx.creds.get('hl_agent_key')).toBe(secret);
    const listed = await t.ctx.creds.list();
    expect(JSON.stringify(listed)).not.toContain('cdcd');
  });
  it('one active copy per source position is enforced by the database', async () => {
    await follow(t);
    const tr = (await t.db.query(`SELECT id FROM traders`)).rows[0].id;
    const sp = (await t.db.query(`INSERT INTO source_positions(trader_id, invo_user_id, base_id, coin, direction, status) VALUES ($1,'trader1','b','SOL','long','open') RETURNING id`, [tr])).rows[0].id;
    const ins = () => t.db.query(`INSERT INTO positions(mode, source_position_id, trader_id, coin, direction, status) VALUES ('paper',$1,$2,'SOL','long','open')`, [sp, tr]);
    await ins();
    await expect(ins()).rejects.toThrow(/positions_one_per_source/);
  });
});

describe('Invo follow / discovery integration (fake Invo HTTP)', () => {
  it('follow calls Invo follow and stores the trader; unfollow keeps Invo follow while positions exist', async () => {
    const r = await follow(t, 'alice');
    expect(r.invoFollowStatus).toBe('ok');
    expect(t.invo.calls.find(c => c.path === '/v1_0/users/follow')?.body).toEqual({ objectId: 'alice' });
    await new TraderService(t.ctx).unfollow(r.traderId, 'manage_until_close', 'test');
    expect(t.invo.calls.find(c => c.path === '/v1_0/users/unfollow')?.body).toEqual({ objectId: 'alice' }); // no positions → unfollowed on Invo
  });
  it('manual follow only attaches stats from a portfolio the trader actually owns (Invo ignores userId)', async () => {
    const mk = (id: string, name: string, closed: number) => ({ id: `pf-${id}`, ownerId: id, owner: { username: name }, closedPositions: closed, wonPositions: closed - 10, lostPositions: 10, winRate: 90, percentChange: 500, liquidated: false, createdAt: '2025-01-01T00:00:00Z' });
    // the fake behaves like real Invo: the 'user' filter returns everyone's portfolios
    t.invo.portfolios = [mk('star-id', 'star', 3000), mk('bob-id', 'bob', 150)];
    t.invo.users = [{ id: 'nobody-id', username: 'nobody' }];
    await follow(t, 'bob-id');
    await follow(t, 'nobody-id');
    const rows = (await t.db.query(`SELECT invo_user_id, username, stats->>'ownerId' AS owner, primary_portfolio_id FROM traders ORDER BY invo_user_id`)).rows;
    expect(rows.find(r => r.invo_user_id === 'bob-id')).toMatchObject({ username: 'bob', owner: 'bob-id', primary_portfolio_id: 'pf-bob-id' });
    // no portfolio of their own: real username from Invo, no stats — never 'star'
    expect(rows.find(r => r.invo_user_id === 'nobody-id')).toMatchObject({ username: 'nobody', owner: null, primary_portfolio_id: null });
  });
  it('following by a known username resolves to that trader\'s id', async () => {
    await new TraderService(t.ctx).upsertTrader('carol-uuid', 'CarolTrades');
    const r = await follow(t, 'caroltrades');
    const row = (await t.db.query(`SELECT invo_user_id FROM traders WHERE id=$1`, [r.traderId])).rows[0];
    expect(row.invo_user_id).toBe('carol-uuid');
    expect(t.invo.calls.find(c => c.path === '/v1_0/users/follow')?.body).toEqual({ objectId: 'carol-uuid' });
  });
  it('follow by username (with or without @) resolves the real id through Invo', async () => {
    t.invo.identityUsers = false;
    t.invo.users = [{ id: 'e4880f63-cf60-4027-8721-3b57a364534c', username: 'LazyLegendX', name: 'Lazylegend', verified: true }];
    const r = await follow(t, '@lazylegendx');
    const row = (await t.db.query(`SELECT invo_user_id, username FROM traders WHERE id=$1`, [r.traderId])).rows[0];
    expect(row).toEqual({ invo_user_id: 'e4880f63-cf60-4027-8721-3b57a364534c', username: 'LazyLegendX' });
    expect(t.invo.calls.find(c => c.path === '/v1_0/users/follow')?.body).toEqual({ objectId: 'e4880f63-cf60-4027-8721-3b57a364534c' });
    // unknown username → clear error, nothing followed
    await expect(follow(t, 'no_such_trader')).rejects.toThrow(/No Invo user with the username or id "no_such_trader"/);
    expect((await t.db.query(`SELECT count(*)::int c FROM followed_traders`)).rows[0].c).toBe(1);
  });
  it('search returns Invo users annotated with follow / blacklist status', async () => {
    t.invo.users = [
      { id: 'u1', username: 'inquisitor', name: 'Inquisitor', verified: true },
      { id: 'u2', username: 'inquestra' },
      { id: 'u3', username: 'someone_else' },
    ];
    const svc = new TraderService(t.ctx);
    await svc.follow('u1', 'manual', 'test');
    const r = await svc.search('@inq');
    expect(r.map(x => x.username)).toEqual(['inquisitor', 'inquestra']);
    expect(r[0]).toMatchObject({ invoUserId: 'u1', following: true, verified: true, blacklisted: false });
    expect(r[1]).toMatchObject({ invoUserId: 'u2', following: false, traderId: null });
    expect(t.invo.calls.find(c => c.path === '/v1_0/search/users')?.body).toEqual({ query: 'inq' });
    await expect(svc.search('a')).rejects.toThrow(/at least 2/);
  });
  it('stats from the per-user endpoint keep return/liquidation already known from discovery', async () => {
    const pf = { id: 'pf-x', ownerId: 'x-id', owner: { username: 'x' }, closedPositions: 120, wonPositions: 100, lostPositions: 20, winRate: 83, percentChange: 900, liquidated: false, createdAt: '2025-01-01T00:00:00Z' };
    t.invo.portfolios = [pf];
    await new DiscoveryService(t.ctx).run('manual');                  // trending list → has percentChange
    pf.closedPositions = 130;                                          // newer data via per-user endpoint
    await new TraderService(t.ctx).refreshStats('x-id');
    const st = (await t.db.query(`SELECT stats FROM traders WHERE invo_user_id='x-id'`)).rows[0].stats;
    expect(st).toMatchObject({ closedPositions: 130, percentChange: 900, liquidated: false });
  });
  it('import from Invo: lists every account the user follows on Invo (paged) with app status', async () => {
    t.invo.identityUsers = false;
    t.invo.invoFollowing = Array.from({ length: 63 }, (_, i) => ({ id: `id-${String(i).padStart(2, '0')}`, username: `trader_${String(i).padStart(2, '0')}` }));
    t.invo.users = t.invo.invoFollowing;
    const svc = new TraderService(t.ctx);
    await svc.follow('trader_05', 'manual', 'test');                    // by username → resolved to id-05
    const bl = await svc.upsertTrader('id-07', 'trader_07');
    await svc.blacklist(bl.id, 'no', 'test');
    const r = await svc.invoFollowing();
    expect(r.account).toEqual({ invoUserId: 'me-id', username: 'me' });
    expect(r.traders).toHaveLength(63);                                   // pages of 50 → both pages read
    expect(t.invo.calls.filter(c => c.path === '/v1_0/users/get_following').map(c => c.body.params.page)).toEqual([1, 2]);
    expect(r.traders.at(-1)).toMatchObject({ invoUserId: 'id-05', following: true });   // already followed sorted last
    expect(r.traders.find(x => x.invoUserId === 'id-07')).toMatchObject({ following: false, blacklisted: true });
    expect(r.traders.find(x => x.invoUserId === 'id-10')).toMatchObject({ following: false, blacklisted: false, traderId: null });
    // the import follows by id; ids that don't look like UUIDs must still resolve (id lookup fallback)
    const f = await svc.follow('id-10', 'manual', 'test');
    expect(f.alreadyFollowing).toBe(false);
    expect((await t.db.query(`SELECT invo_user_id, username FROM traders WHERE id=$1`, [f.traderId])).rows[0]).toEqual({ invo_user_id: 'id-10', username: 'trader_10' });
  });
  it('following someone already followed is reported, not repeated (no second Invo call, no second alert)', async () => {
    const svc = new TraderService(t.ctx);
    const first = await svc.follow('dup-id', 'manual', 'test');
    expect(first).toMatchObject({ alreadyFollowing: false, invoFollowStatus: 'ok' });
    const again = await svc.follow('dup-id', 'manual', 'test');
    expect(again).toMatchObject({ alreadyFollowing: true, invoFollowStatus: 'skipped', traderId: first.traderId });
    expect(t.invo.calls.filter(c => c.path === '/v1_0/users/follow')).toHaveLength(1);
    expect((await t.db.query(`SELECT count(*)::int c FROM notifications WHERE kind='trader_followed'`)).rows[0].c).toBe(1);
  });
  it('the "now following" alert shows the username even when following by id', async () => {
    t.invo.identityUsers = false;
    t.invo.users = [{ id: '0fd9eec9-f734-4d3d-9c57-609b0970ca5a', username: 'bundftd' }];
    await new TraderService(t.ctx).follow('0fd9eec9-f734-4d3d-9c57-609b0970ca5a', 'manual', 'test');
    const msgs = (await t.db.query(`SELECT message FROM notifications WHERE kind='trader_followed'`)).rows.map(r => r.message);
    expect(msgs).toEqual(['👤 Now following @bundftd']);
  });
  it('discovery scores and stores candidates, auto-follows within limits, skips blacklisted', async () => {
    const mk = (id: string, wr: number) => ({ id: `pf-${id}`, ownerId: id, owner: { username: id }, closedPositions: 200, wonPositions: 180, lostPositions: 20, winRate: wr, percentChange: 1000, liquidated: false, createdAt: '2025-01-01T00:00:00Z' });
    t.invo.portfolios = [mk('user-a', 90), mk('user-b', 85), mk('user-c', 50), mk('user-d', 95)];
    const d = await new TraderService(t.ctx).upsertTrader('user-d');
    await new TraderService(t.ctx).blacklist(d.id, 'nope', 'test');
    await t.ctx.settings.update('discovery', { autoFollow: true, maxFollowed: 1 }, 'test');
    const r = await new DiscoveryService(t.ctx).run('manual');
    expect(r).toMatchObject({ scanned: 4, qualified: 3, autoFollowed: 1 });
    const followed = (await t.db.query(`SELECT t.invo_user_id, f.source FROM followed_traders f JOIN traders t ON t.id=f.trader_id WHERE f.status='active'`)).rows;
    expect(followed).toEqual([{ invo_user_id: 'user-a', source: 'auto' }]); // d blacklisted, max 1
    const c = (await t.db.query(`SELECT qualified, qualification FROM traders WHERE invo_user_id='user-c'`)).rows[0];
    expect(c.qualified).toBe(false);
    expect(c.qualification.find((x: any) => x.criterion === 'winRate').passed).toBe(false);
  });
});
