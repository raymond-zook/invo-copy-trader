import { describe, expect, it } from 'vitest';
import { AvatarCache, sniffImageType } from '../../src/api/avatars.js';
import { avatarUrlAllowed, profileOf } from '../../src/traders/profile.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
const PHOTO = 'https://d112q0mhwynmtz.cloudfront.net/2026/12/9/a.png';

function fakeFetch(body: Buffer, status = 200, headers: Record<string, string> = {}) {
  const calls: { url: string; init: any }[] = [];
  const f = (async (url: string, init: any) => { calls.push({ url, init }); return new Response(new Uint8Array(body), { status, headers }); }) as unknown as typeof fetch;
  return { f, calls };
}

describe('trader photos', () => {
  it('recognises PNG, JPEG, GIF and WebP by their first bytes, nothing else', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>'))).toBeNull();
    expect(sniffImageType(Buffer.from('<html>'))).toBeNull();
  });

  it("only fetches from Invo's image hosts over https", () => {
    expect(avatarUrlAllowed(PHOTO)).toBe(true);
    expect(avatarUrlAllowed('https://involio-images.s3.us-west-2.amazonaws.com/x.jpg')).toBe(true);
    for (const bad of ['http://d112q0mhwynmtz.cloudfront.net/a.png', 'https://evil.example/a.png', 'https://d112q0mhwynmtz.cloudfront.net:8443/a.png',
      'https://user:pw@d112q0mhwynmtz.cloudfront.net/a.png', 'https://d112q0mhwynmtz.cloudfront.net.evil.example/a.png', 'http://169.254.169.254/latest', null, 42, 'not a url']) {
      expect(avatarUrlAllowed(bad)).toBe(false);
    }
  });

  it('reads the photo fields of an Invo user or post owner', () => {
    expect(profileOf({ ownerAvatarUrl: PHOTO, ownerAvatarColor: '#5191B5' })).toEqual({ avatarUrl: PHOTO, avatarColor: '#5191B5' });
    expect(profileOf({ ownerAvatarUrl: null, ownerAvatarColor: 'red; background:url(x)' })).toEqual({ avatarUrl: null, avatarColor: null });
    expect(profileOf({ username: 'x' })).toEqual({}); // says nothing: keep what is stored
    expect(profileOf(null)).toEqual({});
  });

  it('fetches once without following redirects, then serves from memory; one fetch for simultaneous requests', async () => {
    const { f, calls } = fakeFetch(PNG);
    const c = new AvatarCache(f);
    const [a, b] = await Promise.all([c.get(PHOTO), c.get(PHOTO)]);
    expect(a).toEqual({ type: 'image/png', body: PNG });
    expect(b.body).toEqual(PNG);
    await c.get(PHOTO);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe('error');
  });

  it('refuses other hosts (without fetching), non-images, failed fetches and oversized photos', async () => {
    const { f, calls } = fakeFetch(PNG);
    await expect(new AvatarCache(f).get('https://evil.example/a.png')).rejects.toThrow('photo host not allowed');
    expect(calls).toHaveLength(0);
    await expect(new AvatarCache(fakeFetch(Buffer.from('<svg/>')).f).get(PHOTO)).rejects.toThrow('not a PNG, JPEG, GIF or WebP image');
    await expect(new AvatarCache(fakeFetch(PNG, 403).f).get(PHOTO)).rejects.toThrow('photo HTTP 403');
    const small = { ttlMs: 1000, maxBytes: 1000, maxImageBytes: 50, timeoutMs: 1000 };
    await expect(new AvatarCache(fakeFetch(PNG).f, small).get(PHOTO)).rejects.toThrow('photo larger than 50 bytes');
    await expect(new AvatarCache(fakeFetch(PNG, 200, { 'content-length': '999999' }).f, small).get(PHOTO)).rejects.toThrow('photo too large');
  });

  it('keeps memory bounded by dropping the least recently used photos', async () => {
    const { f, calls } = fakeFetch(PNG); // 108 bytes each
    const c = new AvatarCache(f, { ttlMs: 60_000, maxBytes: 250, maxImageBytes: 1000, timeoutMs: 1000 });
    const u = (i: number) => `${PHOTO}?${i}`;
    await c.get(u(1)); await c.get(u(2)); await c.get(u(1)); await c.get(u(3)); // 2 is least recently used
    expect(calls).toHaveLength(3);
    await c.get(u(1)); await c.get(u(3));
    expect(calls).toHaveLength(3); // still cached
    await c.get(u(2));
    expect(calls).toHaveLength(4); // was dropped
  });
});
