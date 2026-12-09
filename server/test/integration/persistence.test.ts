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
    await follow(t, 'bob-id');
    await follow(t, 'nobody-id');
    const rows = (await t.db.query(`SELECT invo_user_id, username, stats->>'ownerId' AS owner, primary_portfolio_id FROM traders ORDER BY invo_user_id`)).rows;
    expect(rows.find(r => r.invo_user_id === 'bob-id')).toMatchObject({ username: 'bob', owner: 'bob-id', primary_portfolio_id: 'pf-bob-id' });
    expect(rows.find(r => r.invo_user_id === 'nobody-id')).toMatchObject({ username: null, owner: null, primary_portfolio_id: null }); // NOT 'star'
  });
  it('following by a known username resolves to that trader\'s id', async () => {
    await new TraderService(t.ctx).upsertTrader('carol-uuid', 'CarolTrades');
    const r = await follow(t, 'caroltrades');
    const row = (await t.db.query(`SELECT invo_user_id FROM traders WHERE id=$1`, [r.traderId])).rows[0];
    expect(row.invo_user_id).toBe('carol-uuid');
    expect(t.invo.calls.find(c => c.path === '/v1_0/users/follow')?.body).toEqual({ objectId: 'carol-uuid' });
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
