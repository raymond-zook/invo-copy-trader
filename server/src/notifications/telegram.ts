import type pg from 'pg';
import type { CredentialStore } from '../crypto/credentials.js';
import type { SettingsService } from '../settings/service.js';
import { errMsg } from '../lib/util.js';
import { logger, scrubSecrets } from '../lib/logger.js';

export async function sendTelegram(botToken: string, chatId: string, text: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const resp = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`Telegram HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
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
        const failed = r.attempts + 1 >= 5;
        await this.db.query(`UPDATE notifications SET attempts=attempts+1, error=$2, status=$3 WHERE id=$1`,
          [r.id, scrubSecrets(errMsg(e)), failed ? 'failed' : 'pending']);
        logger.warn({ err: scrubSecrets(errMsg(e)) }, 'telegram send failed');
        break; // back off until next drain
      }
    }
    return sent;
  }
}
