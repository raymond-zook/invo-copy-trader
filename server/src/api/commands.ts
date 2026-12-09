import type pg from 'pg';
import { COMMAND_KINDS, type CommandKind } from '../worker/commands.js';

/** Enqueue a worker command and wait (bounded) for its result. The API never trades itself. */
export async function dispatch(db: pg.Pool, kind: CommandKind, payload: unknown, actor: string, waitMs = 30_000) {
  if (!(COMMAND_KINDS as readonly string[]).includes(kind)) throw new Error('unknown command');
  const id = (await db.query(`INSERT INTO commands(kind, payload, created_by) VALUES ($1,$2,$3) RETURNING id`, [kind, JSON.stringify(payload ?? {}), actor])).rows[0].id;
  await db.query(`SELECT pg_notify('copytrader_cmd', $1)`, [String(id)]);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const c = (await db.query(`SELECT status, result FROM commands WHERE id=$1`, [id])).rows[0];
    if (c.status === 'done') return { id, status: 'done' as const, result: c.result };
    if (c.status === 'failed') return { id, status: 'failed' as const, error: c.result?.error ?? 'failed' };
    await new Promise(r => setTimeout(r, 250));
  }
  return { id, status: 'pending' as const, note: 'worker has not finished yet — check the command status' };
}
