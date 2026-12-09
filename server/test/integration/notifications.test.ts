import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, type TestEnv } from '../helpers/harness.js';
import { NotificationService } from '../../src/notifications/telegram.js';

let t: TestEnv;
beforeEach(async () => { t = await makeTestEnv(); });
afterEach(async () => { await t.close(); });

/** Mocked Telegram Bot API: records calls; can be told to fail. */
function fakeTelegram() {
  const calls: { url: string; body: any }[] = [];
  let fail = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (fail > 0) { fail--; return new Response('Too Many Requests', { status: 429 }); }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, failNext: (n: number) => { fail = n; } };
}

const statuses = async () => (await t.db.query(`SELECT kind, status, attempts, error FROM notifications ORDER BY id`)).rows;

describe('Telegram notifications', () => {
  it('suppressed while Telegram is disabled or not configured', async () => {
    const tg = fakeTelegram();
    await t.ctx.events.notify('trade_copied', 'copied BTC');
    await new NotificationService(t.db, t.ctx.settings, t.ctx.creds, tg.fetchImpl).drain();
    expect(tg.calls).toHaveLength(0);
    expect((await statuses())[0].status).toBe('suppressed');
  });

  it('sends enabled events, honours per-event toggles, and never puts the token in stored errors', async () => {
    const token = '123456:AAH' + 'x'.repeat(32);
    await t.ctx.creds.set('telegram_bot_token', token);
    await t.ctx.creds.set('telegram_chat_id', '42');
    await t.ctx.settings.update('notifications', { telegramEnabled: true, events: { trade_rejected: false } }, 'test');
    const tg = fakeTelegram();
    const svc = new NotificationService(t.db, t.ctx.settings, t.ctx.creds, tg.fetchImpl);

    await t.ctx.events.notify('trade_copied', 'copied BTC long');
    await t.ctx.events.notify('trade_rejected', 'rejected SOL');
    expect(await svc.drain()).toBe(1);
    expect(tg.calls).toHaveLength(1);
    expect(tg.calls[0].url).toContain('/sendMessage');
    expect(tg.calls[0].body).toMatchObject({ chat_id: '42' });
    expect(tg.calls[0].body.text).toContain('copied BTC long');
    expect((await statuses()).map(r => r.status)).toEqual(['sent', 'suppressed']);

    // transient failure: stays pending, retried on the next drain, error stored without the token
    tg.failNext(1);
    await t.ctx.events.notify('execution_failed', 'order failed');
    expect(await svc.drain()).toBe(0);
    const pending = (await statuses())[2];
    expect(pending.status).toBe('pending');
    expect(pending.error).toContain('429');
    expect(JSON.stringify(await statuses())).not.toContain(token);
    expect(await svc.drain()).toBe(1);
    expect((await statuses())[2].status).toBe('sent');
  });

  it('gives up after 5 attempts', async () => {
    await t.ctx.creds.set('telegram_bot_token', '1:abc');
    await t.ctx.creds.set('telegram_chat_id', '42');
    await t.ctx.settings.update('notifications', { telegramEnabled: true }, 'test');
    const tg = fakeTelegram(); tg.failNext(10);
    const svc = new NotificationService(t.db, t.ctx.settings, t.ctx.creds, tg.fetchImpl);
    await t.ctx.events.notify('api_failure', 'invo down');
    for (let i = 0; i < 6; i++) await svc.drain();
    expect(tg.calls).toHaveLength(5);
    expect((await statuses())[0]).toMatchObject({ status: 'failed', attempts: 5 });
  });
});
