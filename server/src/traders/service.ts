import type { Ctx } from '../core/context.js';
import { TraderOverride } from '../settings/schema.js';
import { errMsg } from '../lib/util.js';
import { normalizeStats, qualify } from '../discovery/qualify.js';
import { activePositions } from '../positions/manager.js';
import { SignalProcessor } from '../signals/processor.js';

export type UnfollowPolicy = 'manage_until_close' | 'close_immediately' | 'manual_review';

export class TraderService {
  constructor(private ctx: Ctx) {}

  async upsertTrader(invoUserId: string, username?: string | null) {
    return (await this.ctx.db.query(
      `INSERT INTO traders(invo_user_id, username) VALUES ($1,$2)
       ON CONFLICT (invo_user_id) DO UPDATE SET username=COALESCE(EXCLUDED.username, traders.username), updated_at=now() RETURNING *`,
      [invoUserId, username ?? null])).rows[0];
  }

  /** Look up a trader's portfolios via the existing get_portfolios_pl 'user' filter and store stats. */
  async refreshStats(invoUserId: string) {
    if (!this.ctx.invo) return null;
    const data = await this.ctx.invo.discoverTraders('user', 1, 10, invoUserId);
    const items: any[] = Array.isArray(data?.items) ? data.items : [];
    // Invo has been observed to IGNORE the userId on this request and return the general trending
    // list. Only a portfolio actually owned by this trader may be attributed to them.
    const own = items
      .map(normalizeStats)
      .filter((st): st is NonNullable<typeof st> => st !== null && st.ownerId === invoUserId)
      .sort((a, b) => (b.closedPositions ?? 0) - (a.closedPositions ?? 0));
    const stats = own[0];
    if (!stats) return null;
    const criteria = (await this.ctx.settings.getAll()).discovery;
    const q = qualify(stats, criteria);
    await this.ctx.db.query(
      `UPDATE traders SET username=COALESCE($2,username), primary_portfolio_id=$3, stats=$4, score=$5, qualified=$6, qualification=$7,
         evaluation_status='evaluated', last_evaluated_at=now(), updated_at=now() WHERE invo_user_id=$1`,
      [invoUserId, stats.username, stats.portfolioId, JSON.stringify(stats), q.score, q.qualified, JSON.stringify(q.results)]);
    return stats;
  }

  /**
   * Invo identifies users by id (a UUID), not username, and has no search endpoint. If a username
   * of a trader we already know (e.g. from discovery) is entered, use that trader's id.
   */
  async resolveId(input: string): Promise<string> {
    const exact = (await this.ctx.db.query(`SELECT 1 FROM traders WHERE invo_user_id=$1 AND username IS DISTINCT FROM $1`, [input])).rows[0];
    if (exact) return input;
    const byName = (await this.ctx.db.query(
      `SELECT invo_user_id FROM traders WHERE lower(username)=lower($1) AND invo_user_id<>$1 ORDER BY updated_at DESC LIMIT 1`, [input])).rows[0];
    return byName ? byName.invo_user_id : input;
  }

  /** Follow in the app AND on Invo (the Invo follow is what puts their trades in our "following" feed). */
  async follow(invoUserId: string, source: 'manual' | 'auto', actor: string) {
    if (!/^[A-Za-z0-9_-]{3,128}$/.test(invoUserId)) throw new Error('invalid Invo user id');
    invoUserId = await this.resolveId(invoUserId);
    const blk = (await this.ctx.db.query(
      `SELECT 1 FROM blacklisted_traders b JOIN traders t ON t.id=b.trader_id WHERE t.invo_user_id=$1`, [invoUserId])).rows[0];
    if (blk && source === 'auto') throw new Error('trader is blacklisted');
    const t = await this.upsertTrader(invoUserId);
    let invoStatus: 'ok' | 'failed' | 'not_required' = 'not_required';
    let invoErr: string | null = null;
    if (this.ctx.invo) {
      try { await this.ctx.invo.followUser(invoUserId); invoStatus = 'ok'; } catch (e) { invoStatus = 'failed'; invoErr = errMsg(e); }
    } else { invoStatus = 'failed'; invoErr = 'Invo credentials not configured'; }
    await this.ctx.db.query(
      `INSERT INTO followed_traders(trader_id, source, status, invo_follow_status, invo_follow_error, followed_at, unfollowed_at, unfollow_policy)
       VALUES ($1,$2,'active',$3,$4,now(),NULL,NULL)
       ON CONFLICT (trader_id) DO UPDATE SET source=CASE WHEN followed_traders.status='active' THEN followed_traders.source ELSE $2 END,
         status='active', invo_follow_status=$3, invo_follow_error=$4, unfollowed_at=NULL, unfollow_policy=NULL,
         followed_at=CASE WHEN followed_traders.status='active' THEN followed_traders.followed_at ELSE now() END`,
      [t.id, source, invoStatus, invoErr]);
    if (blk && source === 'manual') await this.ctx.db.query('DELETE FROM blacklisted_traders WHERE trader_id=$1', [t.id]);
    await this.ctx.events.audit(actor, 'trader.follow', invoUserId, { source, invoStatus });
    await this.ctx.events.notify('trader_followed', `Now following ${t.username ?? invoUserId} (${source})${invoStatus !== 'ok' ? ` — Invo follow ${invoStatus}: ${invoErr}` : ''}`);
    try { await this.refreshStats(invoUserId); } catch { /* stats are best-effort */ }
    return { traderId: t.id, invoFollowStatus: invoStatus, invoError: invoErr };
  }

  /**
   * Unfollow. Existing copies are NEVER silently abandoned:
   *  - manage_until_close (default): positions keep mirroring the trader's exits; the Invo follow is kept
   *    until those positions close (otherwise their close posts would vanish from our feed).
   *  - close_immediately: all copies of this trader are closed now (reduce-only).
   *  - manual_review: copies stop automatic management and are flagged for you.
   */
  async unfollow(traderId: string, policy: UnfollowPolicy, actor: string) {
    const f = (await this.ctx.db.query('SELECT * FROM followed_traders WHERE trader_id=$1', [traderId])).rows[0];
    if (!f || f.status !== 'active') throw new Error('trader is not followed');
    await this.ctx.db.query(`UPDATE followed_traders SET status='unfollowed', unfollowed_at=now(), unfollow_policy=$2 WHERE trader_id=$1`, [traderId, policy]);
    const copies = (await activePositions(this.ctx.db)).filter(p => p.trader_id === traderId);
    const results: string[] = [];
    if (policy === 'manual_review') {
      await this.ctx.db.query(`UPDATE positions SET management='manual_review' WHERE trader_id=$1 AND status IN ('open','needs_review')`, [traderId]);
      results.push(`${copies.length} position(s) set to manual review`);
    } else if (policy === 'close_immediately') {
      const proc = new SignalProcessor(this.ctx);
      for (const p of copies.filter(c => c.status === 'open')) {
        const r = await proc.exit(null, p, 'all', 'manual_close');
        results.push(`${p.coin}: ${r.message}`);
      }
    } else {
      results.push(`${copies.length} position(s) will keep mirroring the trader until they close`);
    }
    await this.maybeInvoUnfollow(traderId);
    await this.ctx.events.audit(actor, 'trader.unfollow', traderId, { policy, results });
    return { results };
  }

  /** Unfollow on Invo only once no copies remain (keeps exit signals flowing). */
  async maybeInvoUnfollow(traderId: string) {
    const t = (await this.ctx.db.query(
      `SELECT t.invo_user_id, f.status, f.invo_follow_status FROM traders t JOIN followed_traders f ON f.trader_id=t.id WHERE t.id=$1`, [traderId])).rows[0];
    if (!t || t.status !== 'unfollowed' || t.invo_follow_status !== 'ok') return false;
    const open = (await this.ctx.db.query(`SELECT 1 FROM positions WHERE trader_id=$1 AND status IN ('opening','open','closing','needs_review') LIMIT 1`, [traderId])).rows[0];
    if (open || !this.ctx.invo) return false;
    try {
      await this.ctx.invo.unfollowUser(t.invo_user_id);
      await this.ctx.db.query(`UPDATE followed_traders SET invo_follow_status='not_required' WHERE trader_id=$1`, [traderId]);
      return true;
    } catch (e) {
      await this.ctx.events.system('invo_unfollow_failed', 'warn', `Invo unfollow failed: ${errMsg(e)}`);
      return false;
    }
  }

  async blacklist(traderId: string, reason: string | null, actor: string, policy: UnfollowPolicy = 'manage_until_close') {
    const f = (await this.ctx.db.query(`SELECT status FROM followed_traders WHERE trader_id=$1`, [traderId])).rows[0];
    if (f?.status === 'active') await this.unfollow(traderId, policy, actor);
    await this.ctx.db.query(`INSERT INTO blacklisted_traders(trader_id, reason) VALUES ($1,$2) ON CONFLICT (trader_id) DO UPDATE SET reason=$2`, [traderId, reason]);
    await this.ctx.events.audit(actor, 'trader.blacklist', traderId, { reason });
  }

  async unblacklist(traderId: string, actor: string) {
    await this.ctx.db.query('DELETE FROM blacklisted_traders WHERE trader_id=$1', [traderId]);
    await this.ctx.events.audit(actor, 'trader.unblacklist', traderId);
  }

  async updateCopySettings(traderId: string, patch: { copyEnabled?: boolean; override?: unknown }, actor: string) {
    if (patch.override !== undefined) {
      const parsed = TraderOverride.safeParse(patch.override);
      if (!parsed.success) throw new Error(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
      await this.ctx.db.query('UPDATE followed_traders SET settings_override=$2 WHERE trader_id=$1', [traderId, JSON.stringify(parsed.data)]);
    }
    if (patch.copyEnabled !== undefined) await this.ctx.db.query('UPDATE followed_traders SET copy_enabled=$2 WHERE trader_id=$1', [traderId, patch.copyEnabled]);
    await this.ctx.events.audit(actor, 'trader.settings', traderId, patch);
  }
}
