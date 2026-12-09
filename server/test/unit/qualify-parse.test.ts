import { describe, expect, it } from 'vitest';
import { normalizeStats, qualify, score } from '../../src/discovery/qualify.js';
import { DiscoverySettings } from '../../src/settings/schema.js';
import { normalizeCoin, parseFeedPost, parseTradePollItem, sourceEventKey } from '../../src/invo/parse.js';

const crit = DiscoverySettings.parse({});
const NOW = Date.parse('2026-12-01T00:00:00Z');
const good = { id: 'pf1', ownerId: 'u1', owner: { username: 'alice' }, closedPositions: 150, wonPositions: 130, lostPositions: 20, winRate: 86.7, percentChange: 900, currentWinStreak: 5, liquidated: false, createdAt: '2026-01-01T00:00:00Z' };

describe('trader qualification', () => {
  it('qualifies a strong trader with all criteria recorded', () => {
    const q = qualify(normalizeStats(good)!, crit, NOW);
    expect(q.qualified).toBe(true);
    expect(q.results.map(r => r.criterion)).toEqual(['closedPositions', 'daysActive', 'winRate', 'percentReturn', 'winLossRatio', 'neverLiquidated']);
  });
  it.each([
    ['closedPositions', { closedPositions: 99 }],
    ['daysActive', { createdAt: '2026-11-01T00:00:00Z' }],
    ['winRate', { winRate: 74 }],
    ['percentReturn', { percentChange: 499 }],
    ['winLossRatio', { wonPositions: 50, lostPositions: 20 }],
    ['neverLiquidated', { liquidated: true }],
  ])('fails on %s', (crit_, patch) => {
    const q = qualify(normalizeStats({ ...good, ...patch })!, crit, NOW);
    expect(q.qualified).toBe(false);
    expect(q.results.find(r => !r.passed)?.criterion).toBe(crit_);
  });
  it('missing data fails closed', () => {
    const q = qualify(normalizeStats({ ownerId: 'u2' })!, crit, NOW);
    expect(q.qualified).toBe(false);
  });
  it('drawdown criterion fails closed when Invo has no drawdown data', () => {
    const q = qualify(normalizeStats(good)!, { ...crit, maxDrawdownPct: 30 }, NOW);
    expect(q.qualified).toBe(false);
    expect(q.results.find(r => r.criterion === 'maxDrawdown')?.note).toMatch(/does not provide/);
  });
  it('maxLosses', () => expect(qualify(normalizeStats(good)!, { ...crit, maxLosses: 10 }, NOW).qualified).toBe(false));
  it('score formula unchanged from original discover.ts', () => {
    // W/L=6.5 → 130 ; WR 86.7*1.5=130.05 ; 900*0.01=9 ; streak 10 ; -losses 10 → 269.05
    expect(score(normalizeStats(good)!)).toBe(269.05);
  });
});

const post = (u: any, extra: any = {}) => ({ id: 'p1', createdAt: '2026-12-01T00:00:00Z', owner: { id: 'u1', username: 'alice' }, update: { ticker: 'SOL', directionLong: true, leverage: 5, entryPrice: 140, isOpen: true, verifiedTrade: true, baseId: 'b1', baseShortId: 'bs1', id: 'upd1', owner: { id: 'u1' }, portfolio: { id: 'pf1' }, entrySize: 2, ...u }, ...extra });

describe('feed parsing', () => {
  it('parses a verified open', () => {
    const r = parseFeedPost(post({}));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.signal).toMatchObject({ coin: 'SOL', direction: 'long', leverage: 5, entryPrice: 140, baseId: 'b1', baseShortId: 'bs1', updateId: 'upd1', invoUserId: 'u1', portfolioId: 'pf1', size: 2, kind: 'active', verified: true });
      expect(sourceEventKey(r.signal)).toBe('post:p1');
    }
  });
  it('parses a close and keys it per source position', () => {
    const r = parseFeedPost(post({ isOpen: false, closingPrice: 150 }));
    expect(r.ok && r.signal.kind).toBe('close');
    if (r.ok) expect(sourceEventKey(r.signal)).toBe('close:b1');
  });
  it('short direction', () => { const r = parseFeedPost(post({ directionLong: false })); expect(r.ok && r.signal.direction).toBe('short'); });
  it('strips -PERP', () => { expect(normalizeCoin('BTC-PERP')).toBe('BTC'); expect(normalizeCoin('kPEPE')).toBe('kPEPE'); });
  it('non-trade posts are not trade-related', () => { const r = parseFeedPost({ id: 'x', text: 'hi' }); expect(!r.ok && r.tradeRelated).toBe(false); });
  it('missing baseId / direction is rejected, never guessed', () => {
    expect(parseFeedPost(post({ baseId: undefined })).ok).toBe(false);
    expect(parseFeedPost(post({ directionLong: 'yes' })).ok).toBe(false);
  });
  it('trade poll parsing only reports closed when explicit', () => {
    expect(parseTradePollItem({ baseShortId: 'x', isOpen: false }).closed).toBe(true);
    expect(parseTradePollItem({ baseShortId: 'x' }).closed).toBe(null);
  });
});
