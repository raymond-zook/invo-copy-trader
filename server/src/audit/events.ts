import type pg from 'pg';
import { logger, scrubSecrets } from '../lib/logger.js';
import type { NotificationEvent } from '../settings/schema.js';

export type Severity = 'info' | 'warn' | 'error' | 'critical';

/**
 * Central event sink: writes system/risk events + audit rows, publishes realtime
 * notifications to the API over Postgres NOTIFY, and enqueues user notifications.
 */
export class EventBus {
  constructor(private db: pg.Pool) {}

  async system(kind: string, severity: Severity, message: string, data?: unknown) {
    const msg = scrubSecrets(message);
    logger[severity === 'critical' ? 'fatal' : severity]({ kind, data }, msg);
    try {
      await this.db.query('INSERT INTO system_events(kind, severity, message, data) VALUES ($1,$2,$3,$4)',
        [kind, severity, msg, data === undefined ? null : JSON.stringify(data)]);
      await this.publish({ type: 'system_event', kind, severity, message: msg });
    } catch (e) {
      logger.error({ err: (e as Error).message }, 'failed to persist system event');
    }
  }

  async risk(kind: string, severity: Severity, message: string, signalId: number | null, data?: unknown) {
    logger.warn({ kind, signalId, data }, message);
    await this.db.query('INSERT INTO risk_events(kind, severity, message, signal_id, data) VALUES ($1,$2,$3,$4,$5)',
      [kind, severity, message, signalId, data === undefined ? null : JSON.stringify(data)]);
    await this.publish({ type: 'risk_event', kind, severity, message });
  }

  async audit(actor: string, action: string, target: string | null, data?: unknown, ip?: string) {
    await this.db.query('INSERT INTO audit_log(actor, action, target, data, ip) VALUES ($1,$2,$3,$4,$5)',
      [actor, action, target, data === undefined ? null : JSON.stringify(data), ip ?? null]);
  }

  /** Queue a user notification; delivery (and preference filtering) is done by NotificationService. */
  async notify(kind: NotificationEvent, message: string) {
    await this.db.query('INSERT INTO notifications(kind, message) VALUES ($1,$2)', [kind, scrubSecrets(message)]);
  }

  async publish(payload: Record<string, unknown>) {
    const s = JSON.stringify(payload);
    // NOTIFY payload limit is 8000 bytes
    await this.db.query(`SELECT pg_notify('copytrader', $1)`, [s.length > 7000 ? JSON.stringify({ type: payload.type }) : s]);
  }
}
