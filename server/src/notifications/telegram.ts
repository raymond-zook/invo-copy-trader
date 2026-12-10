import type pg from 'pg';
import type { CredentialStore } from '../crypto/credentials.js';
import type { SettingsService } from '../settings/service.js';
import { errMsg } from '../lib/util.js';
import { logger, scrubSecrets } from '../lib/logger.js';

export class TelegramError extends Error {
  constructor(message: string, readonly status: number, readonly description: string) { super(message); }
}

export async function sendTelegram(botToken: string, chatId: string, text: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const resp = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) {
    const description = (await resp.text()).slice(0, 200);
    throw new TelegramError(`Telegram HTTP ${resp.status}: ${description}`, resp.status, description);
  }
}

type TelegramCredential = 'telegram_bot_token' | 'telegram_chat_id';

/** Which stored Telegram setting a failed send proves wrong, if any (other failures are transient). */
export function telegramCredentialProblem(e: unknown): { kind: TelegramCredential; reason: string } | null {
  if (!(e instanceof TelegramError)) return null;
  if (e.status === 401 || e.status === 404) return { kind: 'telegram_bot_token', reason: 'Telegram rejected the bot token' };
  if (e.status === 403 || (e.status === 400 && /chat not found|chat_id is empty|PEER_ID_INVALID/i.test(e.description))) {
    return { kind: 'telegram_chat_id', reason: 'Telegram cannot deliver to this chat (wrong chat id, or the bot was blocked or removed)' };
  }
  return null;
}

/**
 * Keeps the Telegram credentials' status true to what happened: both verified once a message was
 * delivered with them; the one Telegram rejected marked invalid (with the reason) after a failure.
 */
export async function recordTelegramOutcome(creds: CredentialStore, error: unknown | null) {
  if (error === null) return creds.markValid(['telegram_bot_token', 'telegram_chat_id']);
  const p = telegramCredentialProblem(error);
  if (p) await creds.setStatus(p.kind, 'invalid', scrubSecrets(`${p.reason}: ${errMsg(error)}`).slice(0, 300));
}

/** Drains the notifications table, honouring per-event preferences. Retries up to 5 times. */
export class NotificationService {
  constructor(private db: pg.Pool, private settings: SettingsService, private creds: CredentialStore, private fetchImpl: typeof fetch = fetch) {}

  async drain(): Promise<number> {
    const s = (await this.settings.getAll()).notifications;
    const rows = (await this.db.query(
      `SELECT id, kind, message, attempts FROM notifications WHERE status='pending' ORDER BY id LIMIT 20`)).rows;
    if (!rows.length) return 0;
    const token = s.telegramEnabled ? await this.creds.get('telegram_bot_token') : null;
    const chat = s.telegramEnabled ? await this.creds.get('telegram_chat_id') : null;
    let sent = 0;
    for (const r of rows) {
      const wanted = s.telegramEnabled && (s.events as Record<string, boolean>)[r.kind] !== false;
      if (!wanted || !token || !chat) {
        await this.db.query(`UPDATE notifications SET status='suppressed' WHERE id=$1`, [r.id]);
        continue;
      }
      try {
        await sendTelegram(token, chat, `[CopyTrader] ${r.message}`, this.fetchImpl);
        await this.db.query(`UPDATE notifications SET status='sent', sent_at=now(), attempts=attempts+1 WHERE id=$1`, [r.id]);
        sent++;
      } catch (e) {
        await recordTelegramOutcome(this.creds, e);
        const failed = r.attempts + 1 >= 5;
        await this.db.query(`UPDATE notifications SET attempts=attempts+1, error=$2, status=$3 WHERE id=$1`,
          [r.id, scrubSecrets(errMsg(e)), failed ? 'failed' : 'pending']);
        logger.warn({ err: scrubSecrets(errMsg(e)) }, 'telegram send failed');
        break; // back off until next drain
      }
    }
    if (sent > 0) await recordTelegramOutcome(this.creds, null);
    return sent;
  }
}
