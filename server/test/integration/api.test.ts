import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow } from '../helpers/flow.js';
import { buildApp } from '../../src/api/app.js';
import { ensureAdmin } from '../../src/api/auth.js';
import { drainCommands } from '../../src/worker/commands.js';

let t: TestEnv; let app: FastifyInstance; let cookie = '';
const H = () => ({ cookie, 'x-requested-with': 'copytrader' });

beforeEach(async () => {
  t = await makeTestEnv();
  await ensureAdmin(t.db, 'admin', 'correct-horse-battery');
  ({ app } = await buildApp({ db: t.db, env: t.ctx.env }));
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
  cookie = String(r.headers['set-cookie']).split(';')[0];
});
afterEach(async () => { await app.close(); await t.close(); });

/** Run the worker's command loop alongside an API call (the API only enqueues). */
async function withWorker<T>(p: Promise<T>): Promise<T> {
  let done = false;
  const loop = (async () => { while (!done) { await drainCommands(t.ctx); await new Promise(r => setTimeout(r, 50)); } })();
  const r = await p; done = true; await loop; return r;
}

describe('dashboard data', () => {
  const get = async (url: string) => {
    const r = await app.inject({ method: 'GET', url, headers: H() });
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  it('account value over time: the current mode only, per range, at most ~400 points', async () => {
    // 50 hours of one-a-minute records (value = 1000 + minutes ago), plus a live record that must not show
    await t.db.query(`INSERT INTO equity_snapshots(mode, equity, available, unrealized_pnl, created_at)
                      SELECT 'paper', 1000 + i, 1000, 0, now() - make_interval(mins => i) FROM generate_series(0, 2999) i`);
    await t.db.query(`INSERT INTO equity_snapshots(mode, equity, available, unrealized_pnl, created_at) VALUES ('live', 5, 5, 0, now())`);
    const day = (await get('/api/equity?range=1d')).body;
    expect(day).toMatchObject({ mode: 'paper', range: '1d', bucketSec: 240 });
    expect(day.points.length).toBeGreaterThan(300);
    expect(day.points.length).toBeLessThanOrEqual(401);
    expect(day.points.every((p: any, i: number) => i === 0 || p.t > day.points[i - 1].t)).toBe(true);
    expect(day.points[0].t).toBeGreaterThanOrEqual(Date.now() - 86400_000 - 60_000);
    expect(day.points.at(-1).v).toBe(1000); // the newest record ends the line
    expect(day.points.some((p: any) => p.v === 5)).toBe(false);
    const all = (await get('/api/equity?range=all')).body;
    expect(all.bucketSec).toBe(480);
    expect(all.points.length).toBeLessThanOrEqual(401);
    expect(all.points[0].v).toBeGreaterThan(2990); // starts at the first record
    // a range longer than the history: the buckets fit the history there is (50 h → 8-minute buckets)
    expect((await get('/api/equity')).body).toMatchObject({ range: '7d', bucketSec: 480 });
    expect((await get('/api/equity?range=5y')).status).toBe(400);
  });

  it('closed copies show their return, open ones their distance to liquidation; traders compare', async () => {
    await follow(t); await setupTrading(t); await baseline(t);
    t.invo.post({ baseId: 'r1' }); // LONG SOL 5x at 140
    await cycle(t);
    const open = (await get('/api/positions')).body;
    expect(open.liquidationWarningPct).toBe(3);
    // the API prices positions with its own market feed (not the test's fake prices), so check the arithmetic
    const o = open.items[0];
    if (o.mark_price !== null) {
      expect(o.liquidation.price).toBe(o.exchange.liquidationPx);
      expect(o.liquidation.distancePct).toBeCloseTo(((o.mark_price - o.liquidation.price) / o.mark_price) * 100, 9);
    } else expect(o.liquidation).toBeNull();
    expect(open.items[0]).not.toHaveProperty('bought_value');
    t.market.mids.SOL = 142;
    t.invo.post({ baseId: 'r1', open: false, closing: 142 });
    await cycle(t);
    const p = (await get('/api/positions?status=closed')).body.items[0];
    expect(p.result.returnPct).toBeCloseTo(((p.realized_pnl - p.fees) / p.result.margin) * 100, 9);
    expect(p.result.movePct).toBeCloseTo((2 / 140) * 100, 9);
    expect(p.liquidation).toBeNull();
    const d = (await get(`/api/traders/${p.trader_id}`)).body;
    expect(d.comparison).toMatchObject({ mode: 'paper', compared: 1, traderWins: 1, copyWins: 1 });
    expect(d.comparison.trades[0].traderMovePct).toBeCloseTo((2 / 140) * 100, 9);
    const list = (await get('/api/traders?filter=followed')).body;
    expect(list[0]).toMatchObject({ copy_closed: 1, copy_wins: 1 });
  });

  it('display settings: Eastern time and the clock are saved like other settings; the bot keeps UTC', async () => {
    expect((await get('/api/settings')).body.display).toEqual({ timeZone: 'local', clock: 'auto' });
    const put = (payload: unknown) => app.inject({ method: 'PUT', url: '/api/settings/display', headers: H(), payload: payload as any });
    expect((await put({ timeZone: 'America/New_York', clock: '12h' })).statusCode).toBe(200);
    expect((await put({ clock: '24h' })).statusCode).toBe(200); // a partial change keeps the zone
    const all = (await get('/api/settings')).body;
    expect(all.display).toEqual({ timeZone: 'America/New_York', clock: '24h' });
    expect(all.notifications.dailySummaryHourUtc).toBe(20); // logic settings untouched (still UTC)
    expect((await put({ timeZone: 'Europe/London' })).statusCode).toBe(400);
    expect((await put({ colour: 'red' })).statusCode).toBe(400);
    expect((await t.db.query(`SELECT count(*)::int AS c FROM audit_log WHERE action='settings.update' AND target='display'`)).rows[0].c).toBe(2);
  });
});

describe('trader photos', () => {
  const PHOTO = 'https://d112q0mhwynmtz.cloudfront.net/2026/12/9/a.png';
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
  it("are served by the API from Invo's image host, cached by the browser, and listed with a version", async () => {
    const fetched: string[] = [];
    const avatarFetch = (async (url: string) => { fetched.push(url); return new Response(new Uint8Array(PNG), { status: 200 }); }) as unknown as typeof fetch;
    const { app: a2 } = await buildApp({ db: t.db, env: t.ctx.env, avatarFetch });
    try {
      t.invo.profiles.trader1 = { ownerAvatarUrl: PHOTO, ownerAvatarColor: '#5191B5' };
      await follow(t);
      const list = JSON.parse((await a2.inject({ method: 'GET', url: '/api/traders?filter=followed', headers: H() })).body);
      expect(list[0]).toMatchObject({ avatar_color: null });
      // the photo arrives with the trader's first post
      await setupTrading(t); await baseline(t);
      t.invo.post({ baseId: 'p1' }); await cycle(t);
      const l2 = JSON.parse((await a2.inject({ method: 'GET', url: '/api/traders?filter=followed', headers: H() })).body);
      expect(l2[0]).toMatchObject({ avatar_color: '#5191B5', avatar_v: expect.stringMatching(/^[0-9a-f]{12}$/) });
      const id = l2[0].id;
      const r = await a2.inject({ method: 'GET', url: `/api/traders/${id}/avatar?v=${l2[0].avatar_v}`, headers: H() });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toBe('image/png');
      expect(r.headers['cache-control']).toBe('private, max-age=604800, immutable');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.rawPayload).toEqual(PNG);
      await a2.inject({ method: 'GET', url: `/api/traders/${id}/avatar?v=${l2[0].avatar_v}`, headers: H() });
      expect(fetched).toEqual([PHOTO]); // fetched once
      // other API responses stay uncached
      expect((await a2.inject({ method: 'GET', url: '/api/traders?filter=followed', headers: H() })).headers['cache-control']).toBe('no-store');
      // login required; no photo → 404; a URL on another host is never fetched
      expect((await a2.inject({ method: 'GET', url: `/api/traders/${id}/avatar` })).statusCode).toBe(401);
      await t.db.query(`UPDATE traders SET avatar_url='https://evil.example/x.png' WHERE id=$1`, [id]);
      expect((await a2.inject({ method: 'GET', url: `/api/traders/${id}/avatar`, headers: H() })).statusCode).toBe(404);
      await t.db.query(`UPDATE traders SET avatar_url=NULL WHERE id=$1`, [id]);
      expect((await a2.inject({ method: 'GET', url: `/api/traders/${id}/avatar`, headers: H() })).statusCode).toBe(404);
      expect(fetched).toEqual([PHOTO]);
    } finally { await a2.close(); }
  });
});

describe('API security', () => {
  it('rejects unauthenticated requests', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/overview' });
    expect(r.statusCode).toBe(401);
  });
  it('wrong password → 401, failure audited', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'nope' } });
    expect(r.statusCode).toBe(401);
    expect((await t.db.query(`SELECT * FROM audit_log WHERE action='auth.login_failed'`)).rows).toHaveLength(1);
  });
  it('login cookie is httpOnly + SameSite=Strict', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    expect(String(r.headers['set-cookie'])).toMatch(/HttpOnly/);
    expect(String(r.headers['set-cookie'])).toMatch(/SameSite=Strict/);
  });
  it('login is rate limited', async () => {
    let last = 0;
    for (let i = 0; i < 7; i++) last = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'x', password: 'y' } })).statusCode;
    expect(last).toBe(429);
  });
  it('mutations without the CSRF header are refused', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/control/pause', headers: { cookie }, payload: {} });
    expect(r.statusCode).toBe(403);
  });
  it('credentials are write-only: never returned by any endpoint', async () => {
    const key = '0x' + 'ef'.repeat(32);
    const put = await withWorker(app.inject({ method: 'PUT', url: '/api/credentials/hl_agent_key', headers: H(), payload: { value: key } }));
    expect(put.statusCode).toBe(200);
    const list = await app.inject({ method: 'GET', url: '/api/credentials', headers: H() });
    expect(list.body).not.toContain('efef');
    expect(JSON.parse(list.body).find((c: any) => c.kind === 'hl_agent_key').configured).toBe(true);
    const audit = await app.inject({ method: 'GET', url: '/api/system/audit', headers: H() });
    expect(audit.body).not.toContain('efef');
  });
  it('invalid credentials are rejected up front', async () => {
    expect((await app.inject({ method: 'PUT', url: '/api/credentials/hl_agent_key', headers: H(), payload: { value: 'nope' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/credentials/invo_refresh_token', headers: H(), payload: { value: 'nope' } })).statusCode).toBe(400);
  });
  it('health endpoint is public and minimal', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/health' });
    expect(r.statusCode).toBe(200);
    expect(Object.keys(JSON.parse(r.body)).sort()).toEqual(['database', 'ok', 'worker']);
  });
});

describe('API behaviour', () => {
  it('settings are validated server-side', async () => {
    const bad = await app.inject({ method: 'PUT', url: '/api/settings/risk', headers: H(), payload: { maxDrawdownPct: 900 } });
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.body).issues[0]).toMatch(/maxDrawdownPct/);
    const live = await app.inject({ method: 'PUT', url: '/api/settings/trading', headers: H(), payload: { mode: 'live' } });
    expect(live.statusCode).toBe(400);
    const ok = await app.inject({ method: 'PUT', url: '/api/settings/risk', headers: H(), payload: { maxDailyLossUsd: 50 } });
    expect(ok.statusCode).toBe(200);
  });
  it('follow / unfollow go through the worker command queue', async () => {
    const f = await withWorker(app.inject({ method: 'POST', url: '/api/traders/follow', headers: H(), payload: { invoUserId: 'alice-123' } }));
    expect(JSON.parse(f.body).status).toBe('done');
    const list = JSON.parse((await app.inject({ method: 'GET', url: '/api/traders?filter=followed', headers: H() })).body);
    expect(list[0]).toMatchObject({ invo_user_id: 'alice-123', follow_source: 'manual', follow_status: 'active' });
    const u = await withWorker(app.inject({ method: 'POST', url: `/api/traders/${list[0].id}/unfollow`, headers: H(), payload: {} }));
    expect(JSON.parse(u.body).status).toBe('done');
    expect(JSON.parse((await app.inject({ method: 'GET', url: '/api/traders?filter=followed', headers: H() })).body)).toHaveLength(0);
  });
  it('a followed trader\'s portfolios can be followed and unfollowed, and other portfolios turned off', async () => {
    t.invo.portfolios = [{ id: 'pf-1', ownerId: 'alice-123', title: 'Main', openTrades: { count: 0, assets: [] } }];
    await withWorker(app.inject({ method: 'POST', url: '/api/traders/follow', headers: H(), payload: { invoUserId: 'alice-123' } }));
    const id = JSON.parse((await app.inject({ method: 'GET', url: '/api/traders?filter=followed', headers: H() })).body)[0].id;
    expect((await app.inject({ method: 'POST', url: `/api/traders/${id}/portfolios/bad%20id/follow`, headers: H(), payload: {} })).statusCode).toBe(400);
    const f = JSON.parse((await withWorker(app.inject({ method: 'POST', url: `/api/traders/${id}/portfolios/pf-1/follow`, headers: H(), payload: {} }))).body);
    expect(f).toMatchObject({ status: 'done', result: { following: true, title: 'Main' } });
    const get = async () => JSON.parse((await app.inject({ method: 'GET', url: `/api/traders/${id}`, headers: H() })).body).trader;
    expect((await get()).followed_portfolios).toEqual([{ id: 'pf-1', title: 'Main' }]);
    expect((await app.inject({ method: 'PATCH', url: `/api/traders/${id}/settings`, headers: H(), payload: { copyOtherPortfolios: false } })).statusCode).toBe(200);
    expect((await get()).copy_other_portfolios).toBe(false);
    const u = JSON.parse((await withWorker(app.inject({ method: 'POST', url: `/api/traders/${id}/portfolios/pf-1/unfollow`, headers: H(), payload: {} }))).body);
    expect(u).toMatchObject({ status: 'done', result: { following: false } });
    expect((await get()).followed_portfolios).toEqual([]);
  });
  it('emergency stop requires explicit confirmation', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/control/emergency-stop', headers: H(), payload: {} });
    expect(r.statusCode).toBe(400);
  });
  it('ACCEPTANCE 9: open positions view is built from exchange state', async () => {
    await follow(t); await setupTrading(t); await baseline(t);
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    const r = JSON.parse((await app.inject({ method: 'GET', url: '/api/positions', headers: H() })).body);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ coin: 'SOL', direction: 'long', size: 0.35, source_entry_price: 140, source_leverage: 5 });
    expect(r.items[0]).toHaveProperty('estimate'); // value estimate (null only without a current price)
    if (r.items[0].mark_price !== null) expect(r.items[0].estimate.value).toBeCloseTo(0.35 * r.items[0].mark_price, 6);
    // exchange snapshot attached from the paper ledger, not from the copy row
    await t.db.query(`UPDATE paper_positions SET szi=0.3 WHERE coin='SOL'`);
    await new Promise(r => setTimeout(r, 3100)); // view cache TTL
    const r2 = JSON.parse((await app.inject({ method: 'GET', url: '/api/positions', headers: H() })).body);
    expect(r2.items[0].exchange.szi).toBe(0.3);
  });
  it('trader search goes through the worker and validates input', async () => {
    t.invo.users = [{ id: 'id-1', username: 'whale_hunter', name: 'Whale', verified: true }];
    const bad = await app.inject({ method: 'GET', url: '/api/traders/search?q=a', headers: H() });
    expect(bad.statusCode).toBe(400);
    const r = await withWorker(app.inject({ method: 'GET', url: '/api/traders/search?q=whale', headers: H() }));
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.status).toBe('done');
    expect(body.result).toEqual([expect.objectContaining({ invoUserId: 'id-1', username: 'whale_hunter', following: false })]);
    const f = await withWorker(app.inject({ method: 'POST', url: '/api/traders/follow', headers: H(), payload: { invoUserId: '@whale_hunter' } }));
    expect(JSON.parse(f.body).status).toBe('done');
    const list = JSON.parse((await app.inject({ method: 'GET', url: '/api/traders?filter=followed', headers: H() })).body);
    expect(list.map((x: any) => x.invo_user_id)).toContain('id-1');
  });
});
