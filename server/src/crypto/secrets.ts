import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: object) => Promise<Buffer>;

export function parseMasterKey(raw: string): Buffer {
  const s = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(s)) key = Buffer.from(s, 'hex');
  else key = Buffer.from(s, 'base64');
  if (key.length !== 32) throw new Error('MASTER_KEY must decode to exactly 32 bytes (use: openssl rand -hex 32)');
  return key;
}

export interface Sealed { ciphertext: Buffer; iv: Buffer; authTag: Buffer }

/** AES-256-GCM with a random 96-bit IV; `aad` binds the ciphertext to its row (credential kind). */
export function seal(key: Buffer, plaintext: string, aad: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return { ciphertext, iv, authTag: c.getAuthTag() };
}

export function open(key: Buffer, s: Sealed, aad: string): string {
  const d = createDecipheriv('aes-256-gcm', key, s.iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(s.authTag);
  return Buffer.concat([d.update(s.ciphertext), d.final()]).toString('utf8');
}

/** Non-reversible short hint to let the user recognise which secret is stored. */
export function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 8);
}

// ── password hashing (scrypt, N=2^15) ──
const N = 32768, r = 8, p = 1, KEYLEN = 64;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const dk = await scrypt(pw, salt, KEYLEN, { N, r, p, maxmem: 128 * N * r * 2 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${dk.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nS, rS, pS, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const nn = Number(nS), rr = Number(rS), pp = Number(pS);
  const dk = await scrypt(pw, Buffer.from(saltB64, 'base64'), expected.length, { N: nn, r: rr, p: pp, maxmem: 128 * nn * rr * 2 });
  return dk.length === expected.length && timingSafeEqual(dk, expected);
}

export function sha256hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
