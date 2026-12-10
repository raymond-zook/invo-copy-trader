import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow } from '../helpers/flow.js';
import { TraderService } from '../../src/traders/service.js';

let t: TestEnv;
beforeEach(async () => { t = await makeTestEnv(); });
afterEach(async () => { await t.close(); });

const A = 'https://d112q0mhwynmtz.cloudfront.net/2026/12/9/alice.png';
const A2 = 'https://d112q0mhwynmtz.cloudfront.net/2026/12/10/alice-new.png';
const photo = async (invoId: string) => (await t.db.query(`SELECT avatar_url, avatar_color FROM traders WHERE invo_user_id=$1`, [invoId])).rows[0];

describe('trader profile photos', () => {
  it('stored when you follow a trader, and kept current by their posts', async () => {
    t.invo.users = [{ id: 'alice', username: 'alice', ownerAvatarUrl: A, ownerAvatarColor: '#112233' }];
    await follow(t, 'alice');
    expect(await photo('alice')).toEqual({ avatar_url: A, avatar_color: '#112233' });
    await setupTrading(t); await baseline(t);
    t.invo.profiles.alice = { ownerAvatarUrl: A2, ownerAvatarColor: '#112233' };
    t.invo.post({ trader: 'alice', baseId: 'x1' }); await cycle(t);
    expect(await photo('alice')).toEqual({ avatar_url: A2, avatar_color: '#112233' });
    t.invo.profiles.alice = { ownerAvatarUrl: null, ownerAvatarColor: '#445566' }; // photo removed on Invo
    t.invo.post({ trader: 'alice', baseId: 'x2' }); await cycle(t);
    expect(await photo('alice')).toEqual({ avatar_url: null, avatar_color: '#445566' });
  });

  it('refreshed from your Invo follows in one read, with a lookup for anyone followed only here', async () => {
    t.invo.users = [{ id: 'alice', username: 'alice' }, { id: 'bob', username: 'bob', ownerAvatarUrl: 'https://d112q0mhwynmtz.cloudfront.net/b.png', ownerAvatarColor: '#000000' }];
    await follow(t, 'alice'); await follow(t, 'bob');
    expect((await photo('bob')).avatar_url).toBe('https://d112q0mhwynmtz.cloudfront.net/b.png');
    t.invo.invoFollowing = [{ id: 'alice', username: 'alice', ownerAvatarUrl: A, ownerAvatarColor: '#5191B5' }]; // bob is not followed on Invo
    t.invo.users[1].ownerAvatarUrl = 'https://d112q0mhwynmtz.cloudfront.net/b2.png';
    const before = t.invo.calls.length;
    expect(await new TraderService(t.ctx).refreshProfiles()).toEqual({ followed: 2, updated: 2 });
    expect(await photo('alice')).toEqual({ avatar_url: A, avatar_color: '#5191B5' });
    expect((await photo('bob')).avatar_url).toBe('https://d112q0mhwynmtz.cloudfront.net/b2.png');
    const used = t.invo.calls.slice(before).map(c => c.path);
    expect(used.filter(p => p === '/v1_0/users/get_following')).toHaveLength(1);
    expect(used.filter(p => p === '/v1_0/users/get_user')).toHaveLength(2); // the account itself + bob
    expect(await new TraderService(t.ctx).refreshProfiles()).toEqual({ followed: 2, updated: 0 }); // nothing changed: no writes
  });
});
