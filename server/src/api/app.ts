import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import type pg from 'pg';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import { COOKIE, changePassword, csrfOk, login, logout, sessionUser } from './auth.js';
import { dispatch } from './commands.js';
import { Views } from './views.js';
import { SettingsService, SettingsValidationError } from '../settings/service.js';
import { SettingsSchemas, type SettingsKey } from '../settings/schema.js';
import { CredentialStore, CREDENTIAL_KINDS, type CredentialKind } from '../crypto/credentials.js';
import { parseMasterKey } from '../crypto/secrets.js';
import { jwtExpiry } from '../invo/client.js';
import { EventBus } from '../audit/events.js';
import { dbHealthy, n } from '../db/pool.js';
import { ethers } from 'ethers';
import { logger } from '../lib/logger.js';
import { AvatarCache } from './avatars.js';
import { avatarUrlAllowed } from '../traders/profile.js';
import { compareTrader } from '../traders/comparison.js';

export interface ApiDeps {
  db: pg.Pool; env: Env;
  /** fetch used for trader photos (tests inject a fake) */
  avatarFetch?: typeof fetch;
}

const uuid = z.string().uuid();
const SETTINGS_KEYS = Object.keys(SettingsSchemas) as SettingsKey[];

export async function buildApp({ db, env, avatarFetch }: ApiDeps): Promise<{ app: FastifyInstance; broadcast: (msg: string) => void }> {
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 256 * 1024 });
  const settings = new SettingsService(db);
  const avatars = new AvatarCache(avatarFetch);
  const creds = new CredentialStore(db, parseMasterKey(env.MASTER_KEY));
  const views = new Views(db, env, creds);
  const events = new EventBus(db);
  const secure = env.PUBLIC_ORIGIN.startsWith('https://');
  const sockets = new Set<any>();

  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(websocket);

  // ── security headers on every API response ──
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store'); // trader photos set their own
    reply.header('Referrer-Policy', 'same-origin');
    return payload;
  });

  // ── authentication + CSRF for everything except login/health ──
  const PUBLIC = new Set(['/api/auth/login', '/api/health']);
  app.addHook('preHandler', async (req, reply) => {
    if (PUBLIC.has(req.routeOptions.url ?? '')) return;
    const user = await sessionUser(db, req.cookies[COOKIE]);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    if (!csrfOk(req)) return reply.code(403).send({ error: 'missing x-requested-with header' });
    req.user = user;
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof SettingsValidationError) return reply.code(400).send({ error: 'validation', issues: err.issues });
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'validation', issues: err.issues.map(i => `${i.path.join('.')}: ${i.message}`) });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    logger.error({ err: err.message }, 'api error');
    return reply.code(500).send({ error: 'internal error' });
  });

  const actor = (req: FastifyRequest) => `user:${req.user?.username ?? 'unknown'}`;
  const cmd = async (req: FastifyRequest, kind: Parameters<typeof dispatch>[1], payload: unknown, waitMs?: number) => {
    const r = await dispatch(db, kind, payload, actor(req), waitMs);
    await events.audit(actor(req), `command.${kind}`, null, payload, req.ip);
    return r;
  };

  // ───────────── auth ─────────────
  app.post('/api/auth/login', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    const b = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) }).parse(req.body);
    const r = await login(db, b.username, b.password, env.SESSION_TTL_HOURS, req.ip, String(req.headers['user-agent'] ?? ''));
    if (!r) {
      await events.audit(`anon`, 'auth.login_failed', b.username, null, req.ip);
      return reply.code(401).send({ error: 'invalid username or password' });
    }
    await events.audit(`user:${r.user.username}`, 'auth.login', null, null, req.ip);
    reply.setCookie(COOKIE, r.token, { path: '/', httpOnly: true, sameSite: 'strict', secure, maxAge: env.SESSION_TTL_HOURS * 3600 });
    return { user: r.user };
  });
  app.post('/api/auth/logout', async (req, reply) => {
    await logout(db, req.cookies[COOKIE]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });
  app.get('/api/auth/me', async req => ({ user: req.user }));
  app.post('/api/auth/password', async (req, reply) => {
    const b = z.object({ current: z.string(), next: z.string().min(12).max(256) }).parse(req.body);
    try { await changePassword(db, req.user!.id, b.current, b.next); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  // ───────────── health (public, minimal) ─────────────
  app.get('/api/health', async (_req, reply) => {
    const ok = await dbHealthy(db);
    let worker = false;
    if (ok) {
      const hb = (await db.query(`SELECT value FROM worker_state WHERE key='heartbeat'`)).rows[0]?.value;
      worker = !!hb?.at && Date.now() - new Date(hb.at).getTime() < env.WORKER_STALE_SEC * 1000;
    }
    return reply.code(ok ? 200 : 503).send({ ok, database: ok, worker });
  });

  // ───────────── overview / health ─────────────
  app.get('/api/overview', async () => views.overview());
  app.get('/api/equity', async req => views.equity(z.object({ range: z.enum(['1d', '7d', '30d', 'all']).default('7d') }).parse(req.query).range));
  app.get('/api/system/health', async () => views.health());
  app.get('/api/system/events', async req => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), severity: z.string().optional() }).parse(req.query);
    const sys = (await db.query(`SELECT 'system' AS source, * FROM system_events ${q.severity ? 'WHERE severity=$2' : ''} ORDER BY id DESC LIMIT $1`, q.severity ? [q.limit, q.severity] : [q.limit])).rows;
    const risk = (await db.query(`SELECT 'risk' AS source, * FROM risk_events ORDER BY id DESC LIMIT $1`, [q.limit])).rows;
    return { system: sys, risk };
  });
  app.get('/api/system/audit', async req => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return (await db.query(`SELECT * FROM audit_log ORDER BY id DESC LIMIT $1`, [q.limit])).rows;
  });
  app.get('/api/system/notifications', async () => (await db.query(`SELECT * FROM notifications ORDER BY id DESC LIMIT 100`)).rows);

  // ───────────── trading control ─────────────
  app.post('/api/control/start', async req => cmd(req, 'start_trading', {}, 60_000));
  app.post('/api/control/resume', async req => cmd(req, 'resume', {}, 60_000));
  app.post('/api/control/pause', async req => cmd(req, 'pause_entries', z.object({ reason: z.string().max(200).optional() }).parse(req.body ?? {})));
  app.post('/api/control/emergency-stop', async req => {
    const b = z.object({ confirm: z.literal(true), reason: z.string().max(200).optional() }).parse(req.body);
    return cmd(req, 'emergency_stop', { reason: b.reason ?? 'dashboard emergency stop' }, 120_000);
  });
  app.post('/api/control/reconcile', async req => cmd(req, 'reconcile_now', {}, 60_000));
  app.post('/api/control/reconcile/adopt', async req => cmd(req, 'adopt_exchange_state', z.object({ coin: z.string().min(1).max(20), confirm: z.literal(true) }).parse(req.body)));
  app.post('/api/control/reset-drawdown', async req => cmd(req, 'reset_drawdown_peak', {}));
  app.post('/api/control/preflight', async req => cmd(req, 'preflight', {}, 60_000));
  app.post('/api/paper/reset', async req => cmd(req, 'reset_paper', z.object({ balance: z.number().positive().max(10_000_000), confirm: z.literal(true) }).parse(req.body)));
  app.get('/api/commands/:id', async req => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return (await db.query(`SELECT * FROM commands WHERE id=$1`, [id])).rows[0] ?? null;
  });

  // ───────────── traders ─────────────
  app.get('/api/traders', async req => {
    const q = z.object({ filter: z.enum(['followed', 'discovered', 'qualified', 'blacklisted', 'pending', 'unfollowed', 'all']).default('all'), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
    const where = {
      followed: `f.status='active'`, unfollowed: `f.status='unfollowed'`, blacklisted: `b.trader_id IS NOT NULL`,
      pending: `t.evaluation_status='pending_evaluation'`, qualified: `t.qualified AND (f.status IS NULL OR f.status<>'active') AND b.trader_id IS NULL`,
      discovered: `(f.status IS NULL OR f.status<>'active') AND b.trader_id IS NULL`, all: 'TRUE',
    }[q.filter];
    const rows = (await db.query(
      `SELECT t.id, t.invo_user_id, t.username, t.primary_portfolio_id, t.stats, t.score, t.qualified, t.evaluation_status, t.last_evaluated_at,
              t.avatar_color, left(md5(t.avatar_url), 12) AS avatar_v,
              f.source AS follow_source, f.status AS follow_status, f.copy_enabled, f.followed_at, f.invo_follow_status, f.invo_follow_error, f.settings_override,
              f.unfollow_policy, b.reason AS blacklist_reason,
              (SELECT COUNT(*) FROM positions p WHERE p.trader_id=t.id AND p.status IN ('opening','open','closing','needs_review')) AS open_copies,
              (SELECT COALESCE(SUM(p.realized_pnl - p.fees),0) FROM positions p WHERE p.trader_id=t.id) AS copy_pnl,
              (SELECT COUNT(*) FROM positions p WHERE p.trader_id=t.id AND p.status='closed') AS copy_closed,
              (SELECT COUNT(*) FROM positions p WHERE p.trader_id=t.id AND p.status='closed' AND p.realized_pnl - p.fees > 0) AS copy_wins
         FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id LEFT JOIN blacklisted_traders b ON b.trader_id=t.id
        WHERE ${where} ORDER BY (f.status='active') DESC NULLS LAST, t.score DESC NULLS LAST LIMIT $1`, [q.limit])).rows;
    return rows.map(r => ({ ...r, score: n(r.score), open_copies: Number(r.open_copies), copy_pnl: n(r.copy_pnl), copy_closed: Number(r.copy_closed), copy_wins: Number(r.copy_wins) }));
  });
  /**
   * A trader's profile photo, fetched from Invo's image host by the API and cached (the dashboard only
   * loads images from its own origin). The page asks for ?v=<hash of the photo URL>, so a changed photo
   * gets a new address and the browser may keep each version.
   */
  app.get('/api/traders/:id/avatar', async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const url = (await db.query(`SELECT avatar_url FROM traders WHERE id=$1`, [id])).rows[0]?.avatar_url;
    if (!avatarUrlAllowed(url)) return reply.code(404).header('Cache-Control', 'private, max-age=300').send({ error: 'no photo' });
    const img = await avatars.get(url).catch(() => null);
    if (!img) return reply.code(404).header('Cache-Control', 'private, max-age=300').send({ error: 'photo unavailable' });
    return reply.header('Content-Type', img.type).header('Cache-Control', 'private, max-age=604800, immutable').send(img.body);
  });
  app.get('/api/traders/:id', async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const t = (await db.query(
      `SELECT t.*, left(md5(t.avatar_url), 12) AS avatar_v, f.source AS follow_source, f.status AS follow_status, f.copy_enabled, f.settings_override, f.followed_at, f.unfollowed_at,
              f.unfollow_policy, f.invo_follow_status, f.invo_follow_error, f.copy_other_portfolios, b.reason AS blacklist_reason,
              (SELECT COALESCE(json_agg(json_build_object('id', fp.portfolio_id, 'title', fp.title) ORDER BY fp.followed_at), '[]'::json)
                 FROM followed_portfolios fp WHERE fp.trader_id=t.id AND fp.status='active') AS followed_portfolios
         FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id LEFT JOIN blacklisted_traders b ON b.trader_id=t.id WHERE t.id=$1`, [id])).rows[0];
    if (!t) return reply.code(404).send({ error: 'not found' });
    const copies = (await db.query(`SELECT * FROM positions WHERE trader_id=$1 ORDER BY opened_at DESC LIMIT 200`, [id])).rows;
    const sources = (await db.query(`SELECT id, base_id, base_short_id, coin, direction, leverage, entry_price, last_size, status, opened_at, closed_at, closing_price FROM source_positions WHERE trader_id=$1 ORDER BY opened_at DESC NULLS LAST LIMIT 200`, [id])).rows;
    const sigs = (await db.query(`SELECT id, event_type, coin, direction, status, status_reason, signal_time, detected_at FROM signals WHERE trader_id=$1 ORDER BY id DESC LIMIT 200`, [id])).rows;
    const closed = copies.filter(c => c.status === 'closed');
    const wins = closed.filter(c => n(c.realized_pnl)! - n(c.fees)! > 0).length;
    const srcClosed = sources.filter(s => s.status === 'closed' && s.closing_price && s.entry_price);
    const srcWins = srcClosed.filter(s => (s.direction === 'long' ? 1 : -1) * (n(s.closing_price)! - n(s.entry_price)!) > 0).length;
    return {
      trader: t, copies, sourcePositions: sources, signals: sigs,
      comparison: await compareTrader(db, id, (await settings.getAll()).trading.mode),
      performance: {
        copied: { closed: closed.length, winRate: closed.length ? (wins / closed.length) * 100 : null, netPnl: closed.reduce((s, c) => s + n(c.realized_pnl)! - n(c.fees)!, 0) },
        observedSource: { closed: srcClosed.length, winRate: srcClosed.length ? (srcWins / srcClosed.length) * 100 : null },
        invo: t.stats,
      },
    };
  });
  // invoUserId may be an Invo user id OR a username (optionally prefixed with @); the worker resolves it.
  const idOrUsername = z.string().trim().regex(/^@?[A-Za-z0-9_.-]{2,128}$/, 'enter an Invo username or user id');
  app.post('/api/traders/follow', async req => cmd(req, 'follow', z.object({ invoUserId: idOrUsername }).parse(req.body), 20_000));
  app.post('/api/traders/lookup', async req => cmd(req, 'lookup_trader', z.object({ invoUserId: idOrUsername }).parse(req.body)));
  // Everyone the connected Invo account follows, with their status in the app (read-only on Invo).
  app.get('/api/traders/invo-following', async req => dispatch(db, 'invo_following', {}, actor(req), 45_000));
  // Read-only search of Invo users (via the worker, which holds the Invo session). Not audited: no side effects.
  app.get('/api/traders/search', async req => {
    const { q } = z.object({ q: z.string().trim().min(2, 'type at least 2 characters').max(64) }).parse(req.query);
    return dispatch(db, 'search_traders', { query: q }, actor(req), 15_000);
  });
  app.post('/api/traders/:id/unfollow', async req => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ policy: z.enum(['manage_until_close', 'close_immediately', 'manual_review']).default('manage_until_close') }).parse(req.body ?? {});
    return cmd(req, 'unfollow', { traderId: id, policy: b.policy }, 60_000);
  });
  app.post('/api/traders/:id/blacklist', async req => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ reason: z.string().max(300).optional(), policy: z.enum(['manage_until_close', 'close_immediately', 'manual_review']).default('manage_until_close') }).parse(req.body ?? {});
    return cmd(req, 'blacklist', { traderId: id, ...b }, 60_000);
  });
  app.delete('/api/traders/:id/blacklist', async req => cmd(req, 'unblacklist', { traderId: z.object({ id: uuid }).parse(req.params).id }));
  // The trader's Invo portfolios and which are copied (read-only on Invo; via the worker's session).
  app.get('/api/traders/:id/portfolios', async req => dispatch(db, 'trader_portfolios', { traderId: z.object({ id: uuid }).parse(req.params).id }, actor(req), 20_000));
  // Follow / unfollow one of a followed trader's portfolios (also on Invo, like following a trader).
  const portfolioParams = z.object({ id: uuid, portfolioId: z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/, 'invalid portfolio id') });
  app.post('/api/traders/:id/portfolios/:portfolioId/follow', async req => {
    const p = portfolioParams.parse(req.params);
    return cmd(req, 'follow_portfolio', { traderId: p.id, portfolioId: p.portfolioId }, 20_000);
  });
  app.post('/api/traders/:id/portfolios/:portfolioId/unfollow', async req => {
    const p = portfolioParams.parse(req.params);
    return cmd(req, 'unfollow_portfolio', { traderId: p.id, portfolioId: p.portfolioId }, 20_000);
  });
  app.patch('/api/traders/:id/settings', async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({
      copyEnabled: z.boolean().optional(), override: z.record(z.string(), z.unknown()).optional(),
      // copy trades the trader posts from portfolios you do not follow (default true)
      copyOtherPortfolios: z.boolean().optional(),
    }).parse(req.body);
    const { TraderOverride } = await import('../settings/schema.js');
    if (b.override) {
      const p = TraderOverride.safeParse(b.override);
      if (!p.success) return reply.code(400).send({ error: 'validation', issues: p.error.issues.map(i => `${i.path.join('.')}: ${i.message}`) });
      await db.query('UPDATE followed_traders SET settings_override=$2 WHERE trader_id=$1', [id, JSON.stringify(p.data)]);
    }
    if (b.copyEnabled !== undefined) await db.query('UPDATE followed_traders SET copy_enabled=$2 WHERE trader_id=$1', [id, b.copyEnabled]);
    if (b.copyOtherPortfolios !== undefined) await db.query('UPDATE followed_traders SET copy_other_portfolios=$2 WHERE trader_id=$1', [id, b.copyOtherPortfolios]);
    await events.audit(actor(req), 'trader.settings', id, b, req.ip);
    return { ok: true };
  });

  // ───────────── discovery ─────────────
  app.post('/api/discovery/run', async req => cmd(req, 'run_discovery', {}, 120_000));
  app.get('/api/discovery/runs', async () => (await db.query(`SELECT * FROM discovery_runs ORDER BY id DESC LIMIT 50`)).rows);

  // ───────────── positions ─────────────
  app.get('/api/positions', async req => {
    const q = z.object({ status: z.enum(['open', 'closed']).default('open'), mode: z.enum(['paper', 'live']).optional() }).parse(req.query);
    return views.positions(q.status, q.mode);
  });
  app.get('/api/positions/:id', async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const p = (await db.query(
      `SELECT p.*, t.invo_user_id, t.username, row_to_json(sp.*) AS source FROM positions p JOIN traders t ON t.id=p.trader_id
         JOIN source_positions sp ON sp.id=p.source_position_id WHERE p.id=$1`, [id])).rows[0];
    if (!p) return reply.code(404).send({ error: 'not found' });
    const [orders, updates, sigs, fills, invoReports] = await Promise.all([
      db.query(`SELECT * FROM orders WHERE position_id=$1 ORDER BY created_at`, [id]),
      db.query(`SELECT * FROM position_updates WHERE position_id=$1 ORDER BY id`, [id]),
      db.query(`SELECT s.*, d.decision, d.reasons, d.sizing, d.risk_checks, d.deviations FROM signals s LEFT JOIN copy_decisions d ON d.signal_id=s.id
                 WHERE s.source_base_id=$1 ORDER BY s.id`, [p.source.base_id]),
      db.query(`SELECT f.* FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=$1 ORDER BY f.filled_at`, [id]),
      db.query(`SELECT id, kind, endpoint, ok, http_status, error, created_at FROM invo_reports WHERE position_id=$1 ORDER BY id`, [id]),
    ]);
    const mids = await views.mids();
    return { position: p, markPrice: mids[p.coin] ?? null, orders: orders.rows.map(o => ({ ...o, hl_action: undefined })), updates: updates.rows, signals: sigs.rows.map(s => ({ ...s, raw: undefined })), fills: fills.rows, invoReports: invoReports.rows };
  });
  app.post('/api/positions/:id/close', async req => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    z.object({ confirm: z.literal(true) }).parse(req.body);
    return cmd(req, 'close_position', { positionId: id }, 60_000);
  });
  app.post('/api/positions/:id/review', async req => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ action: z.enum(['resume_auto', 'mark_closed']), confirm: z.literal(true) }).parse(req.body);
    return cmd(req, 'resolve_review', { positionId: id, action: b.action });
  });

  // ───────────── signals / history ─────────────
  app.get('/api/signals', async req => {
    const q = z.object({ status: z.string().max(30).optional(), traderId: uuid.optional(), limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().optional() }).parse(req.query);
    const conds: string[] = []; const args: unknown[] = [];
    if (q.status) { args.push(q.status); conds.push(`s.status=$${args.length}`); }
    if (q.traderId) { args.push(q.traderId); conds.push(`s.trader_id=$${args.length}`); }
    if (q.before) { args.push(q.before); conds.push(`s.id < $${args.length}`); }
    args.push(q.limit);
    return (await db.query(
      `SELECT s.id, s.event_type, s.coin, s.direction, s.status, s.status_reason, s.source_leverage, s.source_entry_price, s.source_closing_price,
              s.source_size, s.signal_time, s.detected_at, s.processed_at, s.origin, s.invo_user_id, t.username, d.decision, d.deviations
         FROM signals s LEFT JOIN traders t ON t.id=s.trader_id LEFT JOIN copy_decisions d ON d.signal_id=s.id
        ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY s.id DESC LIMIT $${args.length}`, args)).rows;
  });
  app.get('/api/signals/:id', async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const s = (await db.query(`SELECT * FROM signals WHERE id=$1`, [id])).rows[0];
    if (!s) return reply.code(404).send({ error: 'not found' });
    const [dec, ev, ords, ex] = await Promise.all([
      db.query(`SELECT * FROM copy_decisions WHERE signal_id=$1`, [id]), db.query(`SELECT * FROM signal_events WHERE signal_id=$1 ORDER BY id`, [id]),
      db.query(`SELECT * FROM orders WHERE signal_id=$1 ORDER BY created_at`, [id]), db.query(`SELECT * FROM executions WHERE signal_id=$1 ORDER BY id`, [id]),
    ]);
    return { signal: s, decision: dec.rows[0] ?? null, events: ev.rows, orders: ords.rows, executions: ex.rows };
  });
  app.get('/api/history', async req => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().optional() }).parse(req.query);
    return (await db.query(
      `SELECT e.*, s.coin, s.direction, s.event_type, s.signal_time, s.source_entry_price, s.source_closing_price, s.source_leverage, s.invo_user_id, t.username
         FROM executions e LEFT JOIN signals s ON s.id=e.signal_id LEFT JOIN traders t ON t.id=s.trader_id
        ${q.before ? 'WHERE e.id < $2' : ''} ORDER BY e.id DESC LIMIT $1`, q.before ? [q.limit, q.before] : [q.limit])).rows;
  });
  app.get('/api/orders', async req => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return (await db.query(`SELECT id, cloid, mode, position_id, signal_id, purpose, coin, side, size, limit_price, reduce_only, leverage, status, exchange_oid, filled_size, avg_fill_price, fee, error, attempt, created_at, completed_at FROM orders ORDER BY created_at DESC LIMIT $1`, [q.limit])).rows;
  });

  // ───────────── settings ─────────────
  app.get('/api/settings', async () => settings.getAll());
  app.put('/api/settings/:key', async req => {
    const { key } = z.object({ key: z.enum(SETTINGS_KEYS as [SettingsKey, ...SettingsKey[]]) }).parse(req.params);
    const patch = z.record(z.string(), z.unknown()).parse(req.body);
    return settings.update(key, patch as any, actor(req));
  });

  // ───────────── credentials (write-only; never returned) ─────────────
  app.get('/api/credentials', async () => creds.list());
  app.put('/api/credentials/:kind', async (req, reply) => {
    const { kind } = z.object({ kind: z.enum(CREDENTIAL_KINDS.filter(k => k !== 'invo_access_token') as [CredentialKind, ...CredentialKind[]]) }).parse(req.params);
    const { value } = z.object({ value: z.string().trim().min(1).max(4096) }).parse(req.body);
    let expires: Date | null = null;
    if (kind === 'invo_refresh_token') {
      expires = jwtExpiry(value);
      if (!expires) return reply.code(400).send({ error: 'not a valid Invo refresh token (JWT)' });
      if (expires.getTime() < Date.now()) return reply.code(400).send({ error: `token already expired on ${expires.toISOString()}` });
      await creds.remove('invo_access_token');
    }
    if (kind === 'hl_agent_key') { try { new ethers.Wallet(value); } catch { return reply.code(400).send({ error: 'not a valid secp256k1 private key (0x + 64 hex)' }); } }
    if (kind === 'hl_wallet_address' && !ethers.isAddress(value)) return reply.code(400).send({ error: 'not a valid 0x address' });
    await creds.set(kind, value, expires);
    await events.audit(actor(req), 'credentials.set', kind, null, req.ip);
    const reload = await dispatch(db, 'reload_credentials', {}, actor(req), 30_000);
    return { ok: true, reload };
  });
  app.delete('/api/credentials/:kind', async req => {
    const { kind } = z.object({ kind: z.enum(CREDENTIAL_KINDS) }).parse(req.params);
    await creds.remove(kind);
    await events.audit(actor(req), 'credentials.remove', kind, null, req.ip);
    await dispatch(db, 'reload_credentials', {}, actor(req), 30_000);
    return { ok: true };
  });
  app.post('/api/notifications/test', async req => cmd(req, 'test_notification', {}));

  // ───────────── realtime ─────────────
  app.get('/api/ws', { websocket: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.send(JSON.stringify({ type: 'hello' }));
  });

  const broadcast = (msg: string) => { for (const s of sockets) { try { s.send(msg); } catch { /* closed */ } } };
  return { app: app as unknown as FastifyInstance, broadcast };
}
