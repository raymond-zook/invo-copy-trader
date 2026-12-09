import type { DiscoverySettings } from '../settings/schema.js';
import type { z } from 'zod';
import { num } from '../lib/util.js';

type DS = z.infer<typeof DiscoverySettings>;

/** Normalised Invo portfolio stats (from /v1_0/trending/get_portfolios_pl items). */
export interface TraderStats {
  portfolioId: string | null;
  ownerId: string;
  username: string | null;
  closedPositions: number | null;
  wonPositions: number | null;
  lostPositions: number | null;
  winRate: number | null;
  percentChange: number | null;
  currentWinStreak: number | null;
  followerCount: number | null;
  liquidated: boolean | null;
  createdAt: string | null;
  maxDrawdown: number | null;
  isFollowing: boolean | null;
}

export function normalizeStats(t: any): TraderStats | null {
  const ownerId = t?.ownerId ?? t?.owner?.id;
  if (!ownerId) return null;
  return {
    portfolioId: t.id != null ? String(t.id) : null,
    ownerId: String(ownerId),
    username: t.owner?.username ?? null,
    closedPositions: num(t.closedPositions),
    wonPositions: num(t.wonPositions),
    lostPositions: num(t.lostPositions),
    winRate: num(t.winRate),
    percentChange: num(t.percentChange),
    currentWinStreak: num(t.currentWinStreak),
    followerCount: num(t.followerCount),
    liquidated: typeof t.liquidated === 'boolean' ? t.liquidated : null,
    createdAt: typeof t.createdAt === 'string' ? t.createdAt : null,
    // Invo has not been observed to return drawdown; read defensively only if present.
    maxDrawdown: num(t.maxDrawdown) ?? num(t.maxDrawdownPercent),
    isFollowing: typeof t.isFollowing === 'boolean' ? t.isFollowing : null,
  };
}

export interface CriterionResult { criterion: string; passed: boolean; value: number | string | boolean | null; threshold: number | string | boolean | null; note?: string }

export function winLossRatio(s: TraderStats): number | null {
  if (s.wonPositions === null) return null;
  const lost = s.lostPositions ?? 0;
  return lost > 0 ? s.wonPositions / lost : s.wonPositions;
}

export function daysActive(s: TraderStats, now = Date.now()): number | null {
  if (!s.createdAt) return null;
  const t = new Date(s.createdAt).getTime();
  return Number.isNaN(t) ? null : (now - t) / 86_400_000;
}

/**
 * Evaluate every configured criterion. Missing data FAILS the criterion
 * (except where the original discover.ts deliberately skipped it — daysActive when no createdAt;
 * we keep fail-closed instead and say so in the note).
 */
export function qualify(s: TraderStats, c: DS, now = Date.now()): { qualified: boolean; results: CriterionResult[]; score: number } {
  const r: CriterionResult[] = [];
  const ge = (criterion: string, v: number | null, th: number) =>
    r.push({ criterion, passed: v !== null && v >= th, value: v, threshold: th, note: v === null ? 'no data' : undefined });
  ge('closedPositions', s.closedPositions, c.minClosedPositions);
  const days = daysActive(s, now);
  ge('daysActive', days === null ? null : Math.floor(days), c.minDaysActive);
  ge('winRate', s.winRate, c.minWinRate);
  ge('percentReturn', s.percentChange, c.minPercentReturn);
  const wl = winLossRatio(s);
  ge('winLossRatio', wl === null ? null : Math.round(wl * 100) / 100, c.minWinLossRatio);
  if (c.maxLosses !== null) {
    r.push({ criterion: 'maxLosses', passed: s.lostPositions !== null && s.lostPositions <= c.maxLosses, value: s.lostPositions, threshold: c.maxLosses, note: s.lostPositions === null ? 'no data' : undefined });
  }
  if (c.maxDrawdownPct !== null) {
    r.push({ criterion: 'maxDrawdown', passed: s.maxDrawdown !== null && s.maxDrawdown <= c.maxDrawdownPct, value: s.maxDrawdown, threshold: c.maxDrawdownPct, note: s.maxDrawdown === null ? 'Invo does not provide drawdown data — criterion fails closed; disable it to ignore' : undefined });
  }
  if (c.excludeLiquidated) {
    r.push({ criterion: 'neverLiquidated', passed: s.liquidated === false || s.liquidated === null, value: s.liquidated, threshold: false, note: s.liquidated === null ? 'no liquidation data' : undefined });
  }
  return { qualified: r.every(x => x.passed), results: r, score: score(s) };
}

/** Composite score from the original discover.ts, unchanged. */
export function score(s: TraderStats): number {
  const wl = winLossRatio(s) ?? 0;
  const v = wl * 20 + (s.winRate ?? 0) * 1.5 + Math.min(s.percentChange ?? 0, 10000) * 0.01 + (s.currentWinStreak ?? 0) * 2 - (s.lostPositions ?? 0) * 0.5;
  return Math.round(v * 100) / 100;
}
