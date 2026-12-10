import { describe, expect, it } from 'vitest';
import { hashPassword, open, parseMasterKey, seal, verifyPassword } from '../../src/crypto/secrets.js';
import { crossValidate, defaultSettings, TraderOverride, TradingSettings } from '../../src/settings/schema.js';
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
  it('tiered sizing is the default, with 20 / 10 / 25 / 10 % of free cash, 4 open, 85% win rate', () => {
    const d = defaultSettings();
    expect(d.trading).toMatchObject({ sizingMode: 'tiered', tierOpenPositions: 4, tierWinRatePct: 85, tierHighPct: 20, tierLowPct: 10, tierBusyPct: 25, tierBusyLowPct: 10, tierBase: 'account_value', tierBusyBase: 'free_cash' });
  });
  it('a trade past the per-trader limit is shrunk to fit by default', () => {
    expect(defaultSettings().risk.traderLimitPolicy).toBe('cap');
  });
  it('tiered numbers are validated', () => {
    expect(TradingSettings.safeParse({ tierHighPct: 0 }).success).toBe(false);
    expect(TradingSettings.safeParse({ tierLowPct: 101 }).success).toBe(false);
    expect(TradingSettings.safeParse({ tierWinRatePct: 120 }).success).toBe(false);
    expect(TradingSettings.safeParse({ tierOpenPositions: 2.5 }).success).toBe(false);
    expect(TradingSettings.safeParse({ tierOpenPositions: 6, tierWinRatePct: 0, tierBusyLowPct: 100 }).success).toBe(true);
    expect(TradingSettings.safeParse({ tierBase: 'free_cash', tierBusyBase: 'account_value' }).success).toBe(true);
    expect(TradingSettings.safeParse({ tierBase: 'equity' }).success).toBe(false);
    expect(TraderOverride.safeParse({ sizingMode: 'tiered' }).success).toBe(true);
  });
  it('cross-field rules', () => {
    const d = defaultSettings();
    d.trading.allowedAssets = ['SOL']; d.trading.blockedAssets = ['SOL'];
    expect(crossValidate(d).length).toBeGreaterThan(0);
  });
});
