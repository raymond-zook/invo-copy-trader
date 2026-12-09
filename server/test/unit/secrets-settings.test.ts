import { describe, expect, it } from 'vitest';
import { hashPassword, open, parseMasterKey, seal, verifyPassword } from '../../src/crypto/secrets.js';
import { crossValidate, defaultSettings, TradingSettings } from '../../src/settings/schema.js';
import { scrubSecrets } from '../../src/lib/logger.js';

describe('secrets', () => {
  const key = parseMasterKey('ab'.repeat(32));
  it('AES-GCM round trip, bound to its kind', () => {
    const s = seal(key, 'secret-value', 'hl_agent_key');
    expect(s.ciphertext.toString('utf8')).not.toContain('secret');
    expect(open(key, s, 'hl_agent_key')).toBe('secret-value');
    expect(() => open(key, s, 'invo_refresh_token')).toThrow();
  });
  it('rejects short master keys', () => expect(() => parseMasterKey('abcd'.repeat(8))).toThrow());
  it('password hashing', async () => {
    const h = await hashPassword('correct horse');
    expect(await verifyPassword('correct horse', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
  });
  it('scrubs JWTs, hex keys, bearer tokens, telegram tokens', () => {
    const t = scrubSecrets('x eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U y 0x' + 'a'.repeat(64) + ' Bearer abc.def bot123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    expect(t).not.toMatch(/eyJ|aaaa|abc\.def|AAAA/);
  });
});

describe('settings validation', () => {
  it('defaults are paper, not confirmed for live', () => {
    const d = defaultSettings();
    expect(d.trading.mode).toBe('paper');
    expect(d.trading.liveConfirmed).toBe(false);
    expect(crossValidate(d)).toEqual([]);
  });
  it('live without confirmation is invalid', () => {
    const d = defaultSettings();
    d.trading.mode = 'live';
    expect(crossValidate(d)).toContain('live mode requires explicit liveConfirmed=true');
  });
  it('rejects unknown keys and bad values', () => {
    expect(TradingSettings.safeParse({ foo: 1 }).success).toBe(false);
    expect(TradingSettings.safeParse({ maxLeverage: 0 }).success).toBe(false);
    expect(TradingSettings.safeParse({ allowedAssets: ['SOL;DROP'] }).success).toBe(false);
  });
  it('cross-field rules', () => {
    const d = defaultSettings();
    d.trading.allowedAssets = ['SOL']; d.trading.blockedAssets = ['SOL'];
    expect(crossValidate(d).length).toBeGreaterThan(0);
  });
});
