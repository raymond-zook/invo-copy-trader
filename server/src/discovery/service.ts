import type { Ctx } from '../core/context.js';
import { requireInvo } from '../core/context.js';
import { normalizeStats, qualify, type TraderStats } from './qualify.js';
import { TraderService } from '../traders/service.js';
import { errMsg } from '../lib/util.js';

/**
 * Trader discovery — same sources as the original discover.ts:
 *  1. get_portfolios_pl with filters 'trending' and 'all'
 *  2. N pages of the trending feed for extra user ids
 *  3. get_portfolios_pl 'user' enrichment for feed-only users
 * Every candidate is stored with per-criterion results; qualified ones can be auto-followed.
 */
export class DiscoveryService {
  constructor(private ctx: Ctx) {}

  async run(trigger: 'manual' | 'scheduled', actor = 'worker') {
    const settings = (await this.ctx.settings.getAll()).discovery;
    const run = (await this.ctx.db.query(`INSERT INTO discovery_runs(trigger, criteria) VALUES ($1,$2) RETURNING id`, [trigger, JSON.stringify(settings)])).rows[0];
    try {
      const invo = requireInvo(this.ctx);
      const owners = new Map<string, TraderStats>();
      const consider = (raw: any) => {
        const s = normalizeStats(raw);
        if (!s) return;
        const prev = owners.get(s.ownerId);
        if (!prev || (s.closedPositions ?? 0) > (prev.closedPositions ?? 0)) owners.set(s.ownerId, s);
      };
      for (const filter of ['trending', 'all'] as const) {
        try {
          const data = await invo.discoverTraders(filter, 1, 50);
          for (const t of data?.items ?? []) consider(t);
        } catch (e) {
          await this.ctx.events.system('discovery_source_failed', 'warn', `Discovery scan '${filter}' failed: ${errMsg(e)}`);
        }
      }
      const feedUsers = new Set<string>();
      let lastPostId: string | null = null;
      for (let i = 0; i < settings.feedPagesToScan; i++) {
        try {
          const data = await invo.getFeed('trending', lastPostId, 50);
          const items: any[] = data?.items ?? [];
          if (!items.length) break;
          for (const p of items) {
            const owner = p.update?.owner ?? p.owner;
            if (owner?.id) feedUsers.add(String(owner.id));
            lastPostId = p.id != null ? String(p.id) : lastPostId;
          }
        } catch { break; }
      }
      for (const uid of feedUsers) {
        if (owners.has(uid)) continue;
        try {
          const data = await invo.discoverTraders('user', 1, 10, uid);
          const items: any[] = data?.items ?? [];
          for (const t of items) consider(t);
        } catch { /* skip */ }
      }
      await this.ctx.state.markSync('invo', true);

      let qualifiedCount = 0;
      const qualifiedIds: { invoUserId: string; score: number; username: string | null }[] = [];
      for (const s of owners.values()) {
        const q = qualify(s, settings);
        if (q.qualified) { qualifiedCount++; qualifiedIds.push({ invoUserId: s.ownerId, score: q.score, username: s.username }); }
        await this.ctx.db.query(
          `INSERT INTO traders(invo_user_id, username, primary_portfolio_id, stats, score, qualified, qualification, evaluation_status, last_evaluated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'evaluated',now())
           ON CONFLICT (invo_user_id) DO UPDATE SET username=COALESCE(EXCLUDED.username, traders.username), primary_portfolio_id=EXCLUDED.primary_portfolio_id,
             stats=EXCLUDED.stats, score=EXCLUDED.score, qualified=EXCLUDED.qualified, qualification=EXCLUDED.qualification,
             evaluation_status='evaluated', last_evaluated_at=now(), updated_at=now()`,
          [s.ownerId, s.username, s.portfolioId, JSON.stringify(s), q.score, q.qualified, JSON.stringify(q.results)]);
      }

      let autoFollowed = 0;
      if (settings.autoFollow) {
        const active = Number((await this.ctx.db.query(`SELECT COUNT(*) AS c FROM followed_traders WHERE status='active'`)).rows[0].c);
        let slots = Math.max(0, settings.maxFollowed - active);
        const ts = new TraderService(this.ctx);
        for (const q of qualifiedIds.sort((a, b) => b.score - a.score)) {
          if (slots <= 0) break;
          const st = (await this.ctx.db.query(
            `SELECT f.status, b.trader_id IS NOT NULL AS bl, f.unfollowed_at FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id
               LEFT JOIN blacklisted_traders b ON b.trader_id=t.id WHERE t.invo_user_id=$1`, [q.invoUserId])).rows[0];
          // never auto-follow blacklisted, already-followed, or traders the user deliberately unfollowed
          if (st?.bl || st?.status === 'active' || st?.unfollowed_at) continue;
          try { await ts.follow(q.invoUserId, 'auto', actor); autoFollowed++; slots--; } catch (e) {
            await this.ctx.events.system('auto_follow_failed', 'warn', `Auto-follow ${q.invoUserId} failed: ${errMsg(e)}`);
          }
        }
      }
      await this.ctx.db.query(`UPDATE discovery_runs SET finished_at=now(), scanned=$2, qualified=$3, auto_followed=$4 WHERE id=$1`,
        [run.id, owners.size, qualifiedCount, autoFollowed]);
      await this.ctx.state.set('last_discovery_at', new Date().toISOString());
      return { runId: run.id, scanned: owners.size, qualified: qualifiedCount, autoFollowed };
    } catch (e) {
      await this.ctx.db.query(`UPDATE discovery_runs SET finished_at=now(), error=$2 WHERE id=$1`, [run.id, errMsg(e)]);
      throw e;
    }
  }
}
