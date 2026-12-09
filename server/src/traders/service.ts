import type { Ctx } from '../core/context.js';
import { TraderOverride } from '../settings/schema.js';
import { errMsg, traderLabel } from '../lib/util.js';
import { normalizeStats, qualify } from '../discovery/qualify.js';
import type { InvoUserSummary } from '../invo/client.js';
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

  /**
   * Refresh a trader's name and stats from Invo. Uses the per-user portfolio list Invo's own app uses
   * (/portfolios/v2/get_users_portfolios). Only portfolios OWNED by this trader are ever attributed
   * (the older get_portfolios_pl 'user' filter ignores userId and returns the trending list).
   * Fields that response lacks (percentChange, liquidated…) are kept from an earlier discovery scan
   * of the same portfolio, otherwise left unknown.
   */
  async refreshStats(invoUserId: string) {
    if (!this.ctx.invo) return null;
    const invo = this.ctx.invo;
    let items: any[] = [];
    try { items = await invo.getUserPortfolios(invoUserId); } catch { /* fall back below */ }
    if (!items.length) {
      const data = await invo.discoverTraders('user', 1, 10, invoUserId);
      items = Array.isArray(data?.items) ? data.items : [];
    }
    const own = items
      .map(normalizeStats)
      .filter((st): st is NonNullable<typeof st> => st !== null && st.ownerId === invoUserId)
      .sort((a, b) => (b.closedPositions ?? 0) - (a.closedPositions ?? 0));
    let stats = own[0];
    if (!stats) {
      // no portfolio: still record the real username
      const u = await invo.getUser({ userId: invoUserId }).catch(() => null);
      if (u?.username) await this.ctx.db.query(`UPDATE traders SET username=$2, updated_at=now() WHERE invo_user_id=$1`, [invoUserId, u.username]);
      return null;
    }
    const prev = (await this.ctx.db.query(`SELECT stats FROM traders WHERE invo_user_id=$1`, [invoUserId])).rows[0]?.stats;
    if (prev && prev.portfolioId === stats.portfolioId) {
      const merged: any = { ...stats };
      for (const [k, v] of Object.entries(prev)) if (merged[k] === null || merged[k] === undefined) merged[k] = v;
      stats = merged;
    }
    const criteria = (await this.ctx.settings.getAll()).discovery;
    const q = qualify(stats, criteria);
    await this.ctx.db.query(
      `UPDATE traders SET username=COALESCE($2,username), primary_portfolio_id=$3, stats=$4, score=$5, qualified=$6, qualification=$7,
         evaluation_status='evaluated', last_evaluated_at=now(), updated_at=now() WHERE invo_user_id=$1`,
      [invoUserId, stats.username, stats.portfolioId, JSON.stringify(stats), q.score, q.qualified, JSON.stringify(q.results)]);
    return stats;
  }

  /**
   * Accepts an Invo user id OR a username (with or without @). Invo posts carry ids, so a username
   * must be resolved: first against traders we already know, then with Invo's exact username lookup
   * (/users/get_user). Throws if a username cannot be found.
   */
  async resolveId(input: string): Promise<string> {
    const raw = input.trim().replace(/^@/, '');
    const known = (await this.ctx.db.query(`SELECT invo_user_id FROM traders WHERE invo_user_id=$1 AND username IS DISTINCT FROM $1`, [raw])).rows[0];
    if (known) return raw;
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (UUID.test(raw)) return raw.toLowerCase();
    const byName = (await this.ctx.db.query(
      `SELECT invo_user_id FROM traders WHERE lower(username)=lower($1) AND invo_user_id<>$1 ORDER BY updated_at DESC LIMIT 1`, [raw])).rows[0];
    if (byName) return byName.invo_user_id;
    if (this.ctx.invo) {
      const u = (await this.ctx.invo.getUser({ username: raw })) ?? (await this.ctx.invo.getUser({ userId: raw }));
      if (!u?.id) throw new Error(`No Invo user with the username or id "${raw}"`);
      await this.upsertTrader(u.id, u.username);
      return u.id;
    }
    return raw; // offline (no Invo credentials): keep previous behaviour
  }

  /** Search Invo users by (partial) username/name, annotated with our follow/blacklist status. */
  async search(query: string) {
    const q = query.trim().replace(/^@/, '');
    if (q.length < 2) throw new Error('type at least 2 characters');
    if (!this.ctx.invo) throw new Error('Invo credentials not configured (Settings → Connections)');
    return this.annotate((await this.ctx.invo.searchUsers(q)).slice(0, 25));
  }

  /**
   * Everyone the connected Invo account follows, annotated with their status in this app, so they
   * can be imported. Read-only on Invo.
   */
  async invoFollowing() {
    if (!this.ctx.invo) throw new Error('Invo credentials not configured (Settings → Connections)');
    const me = await this.ctx.invo.getCurrentUser();
    if (!me?.id) throw new Error('could not read your Invo account');
    const size = 50; const seen = new Map<string, InvoUserSummary>();
    for (let page = 1; page <= 20; page++) {
      const batch = await this.ctx.invo.getFollowing(me.id, page, size);
      for (const u of batch) if (u?.id && !seen.has(u.id)) seen.set(u.id, u);
      if (batch.length < size) break;
    }
    const traders = await this.annotate([...seen.values()]);
    traders.sort((a, b) => Number(a.following) - Number(b.following) || a.username.localeCompare(b.username));
    return { account: { invoUserId: me.id, username: me.username }, traders };
  }

  private async annotate(users: InvoUserSummary[]) {
    const ids = users.map(u => u.id);
    const local = ids.length ? (await this.ctx.db.query(
      `SELECT t.id AS trader_id, t.invo_user_id, f.status AS follow_status, (b.trader_id IS NOT NULL) AS blacklisted
       FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id LEFT JOIN blacklisted_traders b ON b.trader_id=t.id
       WHERE t.invo_user_id = ANY($1)`, [ids])).rows : [];
    const byId = new Map(local.map((r: any) => [r.invo_user_id, r]));
    return users.map(u => {
      const l: any = byId.get(u.id);
      return {
        invoUserId: u.id, username: u.username, name: u.name ?? null, verified: !!u.verified, isPrivate: !!u.isPrivate,
        avatarColor: u.ownerAvatarColor ?? null,
        traderId: l?.trader_id ?? null, following: l?.follow_status === 'active',
        unfollowedBefore: l?.follow_status === 'unfollowed', blacklisted: !!l?.blacklisted,
      };
    });
  }

  /** Follow in the app AND on Invo (the Invo follow is what puts their trades in our "following" feed). */
  async follow(invoUserId: string, source: 'manual' | 'auto', actor: string) {
    invoUserId = await this.resolveId(invoUserId);
    if (!/^[A-Za-z0-9_.-]{2,128}$/.test(invoUserId)) throw new Error('invalid Invo user id');
    const blk = (await this.ctx.db.query(
      `SELECT 1 FROM blacklisted_traders b JOIN traders t ON t.id=b.trader_id WHERE t.invo_user_id=$1`, [invoUserId])).rows[0];
    if (blk && source === 'auto') throw new Error('trader is blacklisted');
    const t = await this.upsertTrader(invoUserId);
    const existing = (await this.ctx.db.query(`SELECT status FROM followed_traders WHERE trader_id=$1`, [t.id])).rows[0];
    if (existing?.status === 'active') {
      // Already followed in the app: nothing to do (no duplicate Invo call, no duplicate alert).
      return { traderId: t.id, username: t.username as string | null, alreadyFollowing: true, invoFollowStatus: 'skipped' as const, invoError: null };
    }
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
    try { await this.refreshStats(invoUserId); } catch { /* stats are best-effort */ }
    let username: string | null = (await this.ctx.db.query(`SELECT username FROM traders WHERE id=$1`, [t.id])).rows[0]?.username ?? null;
    if (!username && this.ctx.invo) {
      const u = await this.ctx.invo.getUser({ userId: invoUserId }).catch(() => null);
      if (u?.username) { username = u.username; await this.upsertTrader(invoUserId, u.username); }
    }
    // notify only now, so the alert shows the username rather than the raw id
    await this.ctx.events.notify('trader_followed',
      `👤 Now following ${traderLabel(username, invoUserId)}${source === 'auto' ? ' (auto-followed by discovery)' : ''}${invoStatus !== 'ok' ? ` — Invo follow ${invoStatus}: ${invoErr}` : ''}`);
    return { traderId: t.id, username, alreadyFollowing: false, invoFollowStatus: invoStatus, invoError: invoErr };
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

  /** A trader's current Invo portfolios with what is selected for copying (null = all). */
  async portfolios(traderId: string) {
    const t = (await this.ctx.db.query(
      `SELECT t.invo_user_id, f.copy_portfolio_ids FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id WHERE t.id=$1`, [traderId])).rows[0];
    if (!t) throw new Error('trader not found');
    if (!this.ctx.invo) throw new Error('Invo is not connected');
    const items = (await this.ctx.invo.getUserPortfolios(t.invo_user_id)).filter(p => !p?.ownerId || p.ownerId === t.invo_user_id);
    return {
      selected: (t.copy_portfolio_ids ?? null) as string[] | null,
      portfolios: items.map(p => ({
        id: String(p.id), title: String(p.title ?? '').trim(), type: p.type ?? null,
        openTrades: Array.isArray(p.openTrades?.assets) ? p.openTrades.assets.map(String) : [],
        closedPositions: p.closedPositions ?? null, winRate: p.winRate ?? null, plSnapshot: p.plSnapshot ?? null,
        avgHoldTimeSeconds: p.avgHoldTimeSeconds ?? null,
      })),
    };
  }

  async updateCopySettings(traderId: string, patch: { copyEnabled?: boolean; override?: unknown; copyPortfolioIds?: string[] | null }, actor: string) {
    if (patch.copyPortfolioIds !== undefined) {
      const ids = patch.copyPortfolioIds === null ? null : [...new Set(patch.copyPortfolioIds)];
      if (ids && !ids.length) throw new Error('choose at least one portfolio, or copy all of them');
      await this.ctx.db.query('UPDATE followed_traders SET copy_portfolio_ids=$2 WHERE trader_id=$1', [traderId, ids]);
    }
    if (patch.override !== undefined) {
      const parsed = TraderOverride.safeParse(patch.override);
      if (!parsed.success) throw new Error(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
      await this.ctx.db.query('UPDATE followed_traders SET settings_override=$2 WHERE trader_id=$1', [traderId, JSON.stringify(parsed.data)]);
    }
    if (patch.copyEnabled !== undefined) await this.ctx.db.query('UPDATE followed_traders SET copy_enabled=$2 WHERE trader_id=$1', [traderId, patch.copyEnabled]);
    await this.ctx.events.audit(actor, 'trader.settings', traderId, patch);
  }
}
