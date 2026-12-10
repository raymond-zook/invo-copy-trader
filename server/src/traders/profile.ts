import type pg from 'pg';

/**
 * Hosts Invo serves profile photos from (ownerAvatarUrl in feed posts and user objects is on Invo's
 * CloudFront CDN; its image bucket is listed too). The API only ever fetches photos from these.
 */
export const AVATAR_HOSTS = new Set(['d112q0mhwynmtz.cloudfront.net', 'involio-images.s3.us-west-2.amazonaws.com']);

/** A photo URL the API may fetch: https, on one of Invo's image hosts, default port, no credentials. */
export function avatarUrlAllowed(u: unknown): u is string {
  if (typeof u !== 'string' || u.length > 1000) return false;
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && AVATAR_HOSTS.has(x.hostname) && x.port === '' && !x.username && !x.password;
  } catch { return false; }
}

export interface TraderProfile {
  /** undefined = the object does not say (keep what is stored); null = no photo */
  avatarUrl?: string | null;
  avatarColor?: string | null;
}

/** The profile-photo fields of an Invo user or post-owner object. */
export function profileOf(o: unknown): TraderProfile {
  if (!o || typeof o !== 'object') return {};
  const r = o as Record<string, unknown>;
  const out: TraderProfile = {};
  if ('ownerAvatarUrl' in r) {
    const u = r.ownerAvatarUrl;
    out.avatarUrl = typeof u === 'string' && u.startsWith('https://') && u.length <= 1000 ? u : null;
  }
  if ('ownerAvatarColor' in r) {
    const c = r.ownerAvatarColor;
    out.avatarColor = typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : null;
  }
  return out;
}

/** Store a trader's photo and colour when they changed (no write otherwise). Returns true when updated. */
export async function saveProfile(db: pg.Pool, invoUserId: string, p: TraderProfile): Promise<boolean> {
  const hasUrl = p.avatarUrl !== undefined;
  const hasColor = p.avatarColor !== undefined;
  if (!hasUrl && !hasColor) return false;
  const r = await db.query(
    `UPDATE traders SET avatar_url = CASE WHEN $2 THEN $3 ELSE avatar_url END,
                        avatar_color = CASE WHEN $4 THEN $5 ELSE avatar_color END
      WHERE invo_user_id=$1
        AND (($2 AND avatar_url IS DISTINCT FROM $3) OR ($4 AND avatar_color IS DISTINCT FROM $5))`,
    [invoUserId, hasUrl, p.avatarUrl ?? null, hasColor, p.avatarColor ?? null]);
  return (r.rowCount ?? 0) > 0;
}
