import type pg from 'pg';
import { fingerprint, open, seal } from './secrets.js';

export const CREDENTIAL_KINDS = [
  'invo_refresh_token', 'invo_access_token', 'hl_agent_key', 'hl_wallet_address', 'telegram_bot_token', 'telegram_chat_id',
] as const;
export type CredentialKind = typeof CREDENTIAL_KINDS[number];

export interface CredentialInfo {
  kind: CredentialKind;
  configured: boolean;
  fingerprint: string | null;
  status: string | null;
  expiresAt: string | null;
  lastError: string | null;
  updatedAt: string | null;
  /** wallet address is public information; shown in full */
  publicValue?: string;
}

/** Encrypted credential store. Plaintext only ever exists in worker memory. */
export class CredentialStore {
  constructor(private db: pg.Pool, private key: Buffer) {}

  async get(kind: CredentialKind): Promise<string | null> {
    const r = (await this.db.query('SELECT ciphertext, iv, auth_tag FROM authentication_credentials WHERE kind=$1', [kind])).rows[0];
    if (!r) return null;
    return open(this.key, { ciphertext: r.ciphertext, iv: r.iv, authTag: r.auth_tag }, kind);
  }

  async set(kind: CredentialKind, value: string, expiresAt: Date | null = null, status = 'unverified'): Promise<void> {
    const s = seal(this.key, value, kind);
    await this.db.query(
      `INSERT INTO authentication_credentials(kind, ciphertext, iv, auth_tag, fingerprint, expires_at, status, last_error, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,now())
       ON CONFLICT (kind) DO UPDATE SET ciphertext=$2, iv=$3, auth_tag=$4, fingerprint=$5, expires_at=$6, status=$7, last_error=NULL, updated_at=now()`,
      [kind, s.ciphertext, s.iv, s.authTag, fingerprint(value), expiresAt, status],
    );
  }

  async setStatus(kind: CredentialKind, status: 'valid' | 'expired' | 'invalid' | 'unverified', lastError: string | null = null) {
    await this.db.query('UPDATE authentication_credentials SET status=$2, last_error=$3 WHERE kind=$1', [kind, status, lastError]);
  }

  /** Mark credentials verified after they were used successfully (no write when already valid). */
  async markValid(kinds: CredentialKind[]) {
    await this.db.query(`UPDATE authentication_credentials SET status='valid', last_error=NULL WHERE kind = ANY($1) AND status IS DISTINCT FROM 'valid'`, [kinds]);
  }

  async remove(kind: CredentialKind) {
    await this.db.query('DELETE FROM authentication_credentials WHERE kind=$1', [kind]);
  }

  async list(): Promise<CredentialInfo[]> {
    const rows = (await this.db.query('SELECT kind, fingerprint, status, expires_at, last_error, updated_at FROM authentication_credentials')).rows;
    const byKind = new Map(rows.map(r => [r.kind, r]));
    const out: CredentialInfo[] = [];
    for (const kind of CREDENTIAL_KINDS) {
      if (kind === 'invo_access_token') continue; // internal cache, not user-managed
      const r = byKind.get(kind);
      const info: CredentialInfo = {
        kind, configured: !!r, fingerprint: r?.fingerprint ?? null, status: r?.status ?? null,
        expiresAt: r?.expires_at ? new Date(r.expires_at).toISOString() : null,
        lastError: r?.last_error ?? null, updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : null,
      };
      if (r && kind === 'hl_wallet_address') info.publicValue = (await this.get(kind)) ?? undefined;
      out.push(info);
    }
    return out;
  }
}
