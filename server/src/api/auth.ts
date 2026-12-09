import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { hashPassword, randomToken, sha256hex, verifyPassword } from '../crypto/secrets.js';

export const COOKIE = 'ct_session';

export interface SessionUser { id: string; username: string }

declare module 'fastify' {
  interface FastifyRequest { user?: SessionUser }
}

export async function ensureAdmin(db: pg.Pool, username?: string, password?: string): Promise<'created' | 'exists' | 'missing'> {
  const n = Number((await db.query('SELECT COUNT(*) c FROM users')).rows[0].c);
  if (n > 0) return 'exists';
  if (!username || !password) return 'missing';
  if (password.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  await db.query('INSERT INTO users(username, password_hash) VALUES ($1,$2)', [username, await hashPassword(password)]);
  return 'created';
}

export async function login(db: pg.Pool, username: string, password: string, ttlHours: number, ip: string, ua: string) {
  const u = (await db.query('SELECT * FROM users WHERE username=$1', [username])).rows[0];
  // constant-ish time: always run a hash verification
  const ok = await verifyPassword(password, u?.password_hash ?? 'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA');
  if (!u || !ok) return null;
  const token = randomToken(32);
  await db.query(`INSERT INTO sessions(id, user_id, expires_at, ip, user_agent) VALUES ($1,$2, now() + ($3 || ' hours')::interval, $4, $5)`,
    [sha256hex(token), u.id, String(ttlHours), ip, ua.slice(0, 300)]);
  await db.query('UPDATE users SET last_login_at=now() WHERE id=$1', [u.id]);
  return { token, user: { id: u.id, username: u.username } };
}

export async function sessionUser(db: pg.Pool, token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const r = (await db.query(
    `SELECT u.id, u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=$1 AND s.expires_at > now()`, [sha256hex(token)])).rows[0];
  return r ?? null;
}

export async function logout(db: pg.Pool, token: string | undefined) {
  if (token) await db.query('DELETE FROM sessions WHERE id=$1', [sha256hex(token)]);
}

export async function changePassword(db: pg.Pool, userId: string, current: string, next: string) {
  const u = (await db.query('SELECT password_hash FROM users WHERE id=$1', [userId])).rows[0];
  if (!u || !(await verifyPassword(current, u.password_hash))) throw new Error('current password is incorrect');
  if (next.length < 12) throw new Error('new password must be at least 12 characters');
  await db.query('UPDATE users SET password_hash=$2 WHERE id=$1', [userId, await hashPassword(next)]);
  await db.query('DELETE FROM sessions WHERE user_id=$1', [userId]);
}

/** CSRF: same-site strict cookie + required custom header on every mutating request. */
export function csrfOk(req: FastifyRequest): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  return req.headers['x-requested-with'] === 'copytrader';
}

export function unauthorized(reply: FastifyReply) {
  return reply.code(401).send({ error: 'unauthorized' });
}
