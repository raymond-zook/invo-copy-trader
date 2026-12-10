import { avatarUrlAllowed } from '../traders/profile.js';

export interface AvatarImage { type: string; body: Buffer }

/** Image type from the file's first bytes (PNG, JPEG, GIF, WebP); null for anything else (incl. SVG). */
export function sniffImageType(b: Buffer): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

async function readLimited(resp: Response, max: number): Promise<Buffer> {
  if (!resp.body) return Buffer.alloc(0);
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw new Error(`photo larger than ${max} bytes`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Trader photos, fetched by the API from Invo's image hosts only (no redirects followed, size-capped,
 * images only) and kept in memory, so the dashboard can show them under its strict content policy
 * (images from its own origin only) and the browser never contacts Invo's CDN itself.
 */
export class AvatarCache {
  private cache = new Map<string, AvatarImage & { at: number }>();
  private inflight = new Map<string, Promise<AvatarImage>>();
  private bytes = 0;

  constructor(private fetchImpl: typeof fetch = fetch,
    private opts = { ttlMs: 24 * 3600_000, maxBytes: 64 * 1024 * 1024, maxImageBytes: 3 * 1024 * 1024, timeoutMs: 10_000 }) {}

  async get(url: string): Promise<AvatarImage> {
    const hit = this.cache.get(url);
    if (hit && Date.now() - hit.at < this.opts.ttlMs) {
      this.cache.delete(url); this.cache.set(url, hit); // most recently used last
      return hit;
    }
    let p = this.inflight.get(url);
    if (!p) {
      p = this.load(url).finally(() => this.inflight.delete(url));
      this.inflight.set(url, p);
    }
    return p;
  }

  private async load(url: string): Promise<AvatarImage> {
    if (!avatarUrlAllowed(url)) throw new Error('photo host not allowed');
    const resp = await this.fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(this.opts.timeoutMs) });
    if (!resp.ok) throw new Error(`photo HTTP ${resp.status}`);
    if (Number(resp.headers.get('content-length') ?? 0) > this.opts.maxImageBytes) throw new Error('photo too large');
    const body = await readLimited(resp, this.opts.maxImageBytes);
    const type = sniffImageType(body);
    if (!type) throw new Error('not a PNG, JPEG, GIF or WebP image');
    const old = this.cache.get(url);
    if (old) { this.bytes -= old.body.length; this.cache.delete(url); }
    this.cache.set(url, { type, body, at: Date.now() });
    this.bytes += body.length;
    for (const [k, v] of this.cache) { // evict least recently used
      if (this.bytes <= this.opts.maxBytes) break;
      this.cache.delete(k); this.bytes -= v.body.length;
    }
    return { type, body };
  }
}
