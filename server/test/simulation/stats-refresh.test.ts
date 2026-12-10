import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, type TestEnv } from '../helpers/harness.js';
import { follow } from '../helpers/flow.js';
import { refreshFollowedStats, STATS_REFRESH_STATE } from '../../src/traders/stats-refresh.js';
import { TraderService } from '../../src/traders/service.js';

let t: TestEnv;
beforeEach(async () => { t = await makeTestEnv(); });
afterEach(async () => { await t.close(); });

const pf = (owner: string, winRate: number, closed = 40) => {
  const won = Math.round((closed * winRate) / 100);
  return { id: `pf-${owner}`, title: 'Main', ownerId: owner, owner: { username: owner }, closedPositions: closed, wonPositions: won, lostPositions: closed - won, winRate, createdAt: '2025-01-01T00:00:00Z' };
};
const winRate = async (id: string) => Number((await t.db.query(`SELECT stats->>'winRate' AS w FROM traders WHERE invo_user_id=$1`, [id])).rows[0].w);
const HOUR = 3600_000;

describe('daily refresh of followed traders\' Invo stats', () => {
  it('once a day, oldest first, a few per run; a trader without a portfolio waits a day too', async () => {
    t.invo.users = [{ id: 'ta', username: 'ta' }, { id: 'tb', username: 'tb' }, { id: 'tc', username: 'tc' }];
    t.invo.portfolios = [pf('ta', 60), pf('tb', 70)]; // c has no portfolio
    await follow(t, 'ta'); await follow(t, 'tb'); await follow(t, 'tc');
    expect(await winRate('ta')).toBe(60);
    t.invo.portfolios = [pf('ta', 80), pf('tb', 90)]; // their numbers change on Invo

    // c was never evaluated: tried now, then left for a day
    expect(await refreshFollowedStats(t.ctx)).toEqual({ due: 1, refreshed: 0, failed: 0 });
    expect(await refreshFollowedStats(t.ctx)).toEqual({ due: 0, refreshed: 0, failed: 0 });
    expect(await winRate('ta')).toBe(60);

    const day = Date.now() + 24 * HOUR + 60_000;
    expect(await refreshFollowedStats(t.ctx, { now: day, maxPerRun: 2 })).toEqual({ due: 3, refreshed: 2, failed: 0 });
    expect(await winRate('ta')).toBe(80);
    expect(await winRate('tb')).toBe(90);
    expect(await refreshFollowedStats(t.ctx, { now: day })).toEqual({ due: 1, refreshed: 0, failed: 0 }); // c
    expect(await refreshFollowedStats(t.ctx, { now: day })).toEqual({ due: 0, refreshed: 0, failed: 0 });
  });

  it('a failed refresh is tried again an hour later', async () => {
    t.invo.users = [{ id: 'ta', username: 'ta' }];
    t.invo.portfolios = [pf('ta', 60)];
    await follow(t, 'ta');
    t.invo.failPaths.set('/v1_0/portfolios/v2/get_users_portfolios', 500);
    t.invo.failPaths.set('/v1_0/trending/get_portfolios_pl', 500);
    const day = Date.now() + 25 * HOUR;
    expect(await refreshFollowedStats(t.ctx, { now: day })).toEqual({ due: 1, refreshed: 0, failed: 1 });
    expect(await refreshFollowedStats(t.ctx, { now: day + 30 * 60_000 })).toMatchObject({ due: 0 });
    t.invo.failPaths.clear();
    t.invo.portfolios = [pf('ta', 75)];
    expect(await refreshFollowedStats(t.ctx, { now: day + 61 * 60_000 })).toEqual({ due: 1, refreshed: 1, failed: 0 });
    expect(await winRate('ta')).toBe(75);
  });

  it('only followed traders; unfollowed ones are forgotten', async () => {
    t.invo.users = [{ id: 'ta', username: 'ta' }, { id: 'tb', username: 'tb' }];
    t.invo.portfolios = [pf('ta', 60), pf('tb', 70)];
    await follow(t, 'ta'); await follow(t, 'tb');
    const day = Date.now() + 25 * HOUR;
    expect(await refreshFollowedStats(t.ctx, { now: day })).toMatchObject({ due: 2, refreshed: 2 });
    const bId = (await t.db.query(`SELECT id FROM traders WHERE invo_user_id='tb'`)).rows[0].id;
    await new TraderService(t.ctx).unfollow(bId, 'manage_until_close', 'test');
    expect(await refreshFollowedStats(t.ctx, { now: day + 25 * HOUR })).toMatchObject({ due: 1, refreshed: 1 });
    expect(Object.keys((await t.ctx.state.get<Record<string, string>>(STATS_REFRESH_STATE)) ?? {})).toEqual(['ta']);
  });
});
