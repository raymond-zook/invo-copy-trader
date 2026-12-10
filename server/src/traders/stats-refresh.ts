import type { Ctx } from '../core/context.js';
import { errMsg } from '../lib/util.js';
import { logger } from '../lib/logger.js';
import { TraderService } from './service.js';

/** last refresh attempt per followed trader (Invo user id → ISO time) */
export const STATS_REFRESH_STATE = 'trader_stats_attempts';

/**
 * Refresh the Invo stats (win rate, closed trades, return…) of followed traders once a day, so
 * tiered sizing and the per-trader win-rate limit use current numbers. A few traders per run, oldest
 * first; a trader whose refresh failed is tried again an hour later. Traders without a portfolio
 * (nothing to refresh) are tried again the next day.
 */
export async function refreshFollowedStats(ctx: Ctx, opts: { everyHours?: number; maxPerRun?: number; now?: number } = {}) {
  if (!ctx.invo) return { due: 0, refreshed: 0, failed: 0 };
  const every = (opts.everyHours ?? 24) * 3600_000;
  const max = opts.maxPerRun ?? 6;
  const now = opts.now ?? Date.now();
  const attempts = (await ctx.state.get<Record<string, string>>(STATS_REFRESH_STATE)) ?? {};
  const rows = (await ctx.db.query(
    `SELECT t.invo_user_id, t.last_evaluated_at FROM traders t JOIN followed_traders f ON f.trader_id=t.id
      WHERE f.status='active' ORDER BY t.last_evaluated_at NULLS FIRST`)).rows;
  const last = (r: { invo_user_id: string; last_evaluated_at: Date | null }) =>
    Math.max(r.last_evaluated_at ? new Date(r.last_evaluated_at).getTime() : 0, attempts[r.invo_user_id] ? new Date(attempts[r.invo_user_id]).getTime() : 0);
  const due = rows.filter(r => now - last(r) >= every).sort((a, b) => last(a) - last(b));
  const ts = new TraderService(ctx);
  let refreshed = 0, failed = 0;
  for (const r of due.slice(0, max)) {
    try {
      if (await ts.refreshStats(r.invo_user_id)) refreshed++;
      attempts[r.invo_user_id] = new Date(now).toISOString();
    } catch (e) {
      failed++;
      attempts[r.invo_user_id] = new Date(now - every + 3600_000).toISOString();
      logger.warn({ invoUserId: r.invo_user_id, err: errMsg(e) }, 'trader stats refresh failed');
    }
  }
  const followed = new Set(rows.map(r => r.invo_user_id as string));
  for (const k of Object.keys(attempts)) if (!followed.has(k)) delete attempts[k];
  await ctx.state.set(STATS_REFRESH_STATE, attempts);
  return { due: due.length, refreshed, failed };
}
