import type pg from 'pg';
import { z } from 'zod';
import { AllSettings, crossValidate, defaultSettings, SettingsKey, SettingsSchemas } from './schema.js';

export class SettingsValidationError extends Error {
  constructor(readonly issues: string[]) { super(`Invalid settings: ${issues.join('; ')}`); }
}

export class SettingsService {
  constructor(private db: pg.Pool) {}

  /** Load all settings, filling defaults for missing keys/fields. */
  async getAll(): Promise<AllSettings> {
    const rows = (await this.db.query('SELECT key, value FROM settings')).rows;
    const out = defaultSettings() as any;
    for (const r of rows) {
      const schema = (SettingsSchemas as any)[r.key] as z.ZodTypeAny | undefined;
      if (!schema) continue;
      const parsed = schema.safeParse({ ...out[r.key], ...r.value });
      if (parsed.success) out[r.key] = parsed.data;
    }
    return out as AllSettings;
  }

  async update<K extends SettingsKey>(key: K, patch: Partial<AllSettings[K]>, actor: string): Promise<AllSettings> {
    const all = await this.getAll();
    const schema = SettingsSchemas[key] as z.ZodTypeAny;
    const merged = { ...all[key], ...patch };
    const parsed = schema.safeParse(merged);
    if (!parsed.success) {
      throw new SettingsValidationError(parsed.error.issues.map(i => `${key}.${i.path.join('.')}: ${i.message}`));
    }
    const next = { ...all, [key]: parsed.data } as AllSettings;
    const cross = crossValidate(next);
    if (cross.length) throw new SettingsValidationError(cross);
    await this.db.query(
      `INSERT INTO settings(key, value, updated_by) VALUES ($1,$2,$3)
       ON CONFLICT (key) DO UPDATE SET value=$2, version=settings.version+1, updated_at=now(), updated_by=$3`,
      [key, JSON.stringify(parsed.data), actor],
    );
    await this.db.query('INSERT INTO audit_log(actor, action, target, data) VALUES ($1,$2,$3,$4)',
      [actor, 'settings.update', key, JSON.stringify({ patch })]);
    await this.db.query(`SELECT pg_notify('copytrader', $1)`, [JSON.stringify({ type: 'settings', key })]);
    return next;
  }
}
