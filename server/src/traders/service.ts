import type { Ctx } from '../core/context.js';
import { TraderOverride } from '../settings/schema.js';
import { errMsg, traderLabel } from '../lib/util.js';
import { normalizeStats, qualify } from '../discovery/qualify.js';
import type { InvoUserSummary } from '../invo/client.js';
import { activePositions } from '../positions/manager.js';
import { SignalProcessor } from '../signals/processor.js';
import { profileOf, saveProfile } from './profile.js';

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
    const { me, users } = await this.invoFollowingUsers();
    for (const u of users) await saveProfile(this.ctx.db, u.id, profileOf(u)); // photos of traders already known here
    const traders = await this.annotate(users);
    traders.sort((a, b) => Number(a.following) - Number(b.following) || a.username.localeCompare(b.username));
    return { account: { invoUserId: me.id, username: me.username }, traders };
  }

  /** Everyone the connected Invo account follows (raw Invo user objects). */
  private async invoFollowingUsers() {
    if (!this.ctx.invo) throw new Error('Invo credentials not configured (Settings → Connections)');
    const me = await this.ctx.invo.getCurrentUser();
    if (!me?.id) throw new Error('could not read your Invo account');
    const size = 50; const seen = new Map<string, InvoUserSummary>();
    for (let page = 1; page <= 20; page++) {
      const batch = await this.ctx.invo.getFollowing(me.id, page, size);
      for (const u of batch) if (u?.id && !seen.has(u.id)) seen.set(u.id, u);
      if (batch.length < size) break;
    }
    return { me, users: [...seen.values()] };
  }

  /**
   * Refresh the profile photos of the traders you follow: one paged read of your Invo follows covers
   * most of them; any followed here but not on Invo are looked up one by one (at most `max`).
   */
  async refreshProfiles(max = 30) {
    const followed = (await this.ctx.db.query(
      `SELECT t.invo_user_id FROM traders t JOIN followed_traders f ON f.trader_id=t.id WHERE f.status='active'`)).rows.map(r => r.invo_user_id as string);
    let updated = 0;
    const seen = new Set<string>();
    if (this.ctx.invo) {
      const { users } = await this.invoFollowingUsers();
      for (const u of users) { seen.add(u.id); if (await saveProfile(this.ctx.db, u.id, profileOf(u))) updated++; }
      for (const id of followed.filter(x => !seen.has(x)).slice(0, max)) {
        const u = await this.ctx.invo.getUser({ userId: id }).catch(() => null);
        if (u && await saveProfile(this.ctx.db, id, profileOf(u))) updated++;
      }
    }
    return { followed: followed.length, updated };
  }

  private async annotate(users: InvoUserSummary[]) {
    const ids = users.map(u => u.id);
    const local = ids.length ? (await this.ctx.db.query(
      `SELECT t.id AS trader_id, t.invo_user_id, f.status AS follow_status, (b.trader_id IS NOT NULL) AS blacklisted,
              left(md5(t.avatar_url), 12) AS avatar_v
       FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id LEFT JOIN blacklisted_traders b ON b.trader_id=t.id
       WHERE t.invo_user_id = ANY($1)`, [ids])).rows : [];
    const byId = new Map(local.map((r: any) => [r.invo_user_id, r]));
    return users.map(u => {
      const l: any = byId.get(u.id);
      return {
        invoUserId: u.id, username: u.username, name: u.name ?? null, verified: !!u.verified, isPrivate: !!u.isPrivate,
        avatarColor: u.ownerAvatarColor ?? null, avatarV: l?.avatar_v ?? null,
        traderId: l?.trader_id ?? null, following: l?.follow_status === 'active',
        unfollowedBefore: l?.follow_status === 'unfollowed', blacklisted: !!l?.blacklisted,
      };
    });
  }

  /**
   * Follow in the app AND on Invo (the Invo follow is what puts their trades in our "following" feed).
   * source: manual, auto (discovery) or invo (auto-imported because the Invo account follows them).
   * No Invo follow call is made when the Invo account already follows them (imports, and traders whose
   * Invo follow was kept when you unfollowed them here).
   * portfolioOnly: followed for their portfolios (the Invo account watches one): only followed
   * portfolios are copied for them (copy_other_portfolios off), and no Invo follow is made.
   * quiet: no "now following" alert (the caller sends one summary).
   */
  async follow(invoUserId: string, source: 'manual' | 'auto' | 'invo', actor: string, opts: { alreadyOnInvo?: boolean; portfolioOnly?: boolean; quiet?: boolean } = {}) {
    invoUserId = await this.resolveId(invoUserId);
    if (!/^[A-Za-z0-9_.-]{2,128}$/.test(invoUserId)) throw new Error('invalid Invo user id');
    const blk = (await this.ctx.db.query(
      `SELECT 1 FROM blacklisted_traders b JOIN traders t ON t.id=b.trader_id WHERE t.invo_user_id=$1`, [invoUserId])).rows[0];
    if (blk && source !== 'manual') throw new Error('trader is blacklisted');
    const t = await this.upsertTrader(invoUserId);
    const existing = (await this.ctx.db.query(`SELECT status, invo_follow_status FROM followed_traders WHERE trader_id=$1`, [t.id])).rows[0];
    if (existing?.status === 'active') {
      // Already followed in the app: nothing to do (no duplicate Invo call, no duplicate alert).
      return { traderId: t.id, username: t.username as string | null, alreadyFollowing: true, invoFollowStatus: 'skipped' as const, invoError: null };
    }
    let invoStatus: 'ok' | 'failed' | 'not_required' = 'not_required';
    let invoErr: string | null = null;
    if (opts.alreadyOnInvo || existing?.invo_follow_status === 'kept') {
      invoStatus = 'ok';
    } else if (opts.portfolioOnly) {
      invoStatus = 'not_required';
    } else if (this.ctx.invo) {
      try { await this.ctx.invo.followUser(invoUserId); invoStatus = 'ok'; } catch (e) { invoStatus = 'failed'; invoErr = errMsg(e); }
    } else { invoStatus = 'failed'; invoErr = 'Invo credentials not configured'; }
    await this.ctx.db.query(
      `INSERT INTO followed_traders(trader_id, source, status, invo_follow_status, invo_follow_error, followed_at, unfollowed_at, unfollow_policy, copy_other_portfolios)
       VALUES ($1,$2,'active',$3,$4,now(),NULL,NULL,NOT $5)
       ON CONFLICT (trader_id) DO UPDATE SET source=CASE WHEN followed_traders.status='active' THEN followed_traders.source ELSE $2 END,
         status='active', invo_follow_status=$3, invo_follow_error=$4, unfollowed_at=NULL, unfollow_policy=NULL,
         followed_at=CASE WHEN followed_traders.status='active' THEN followed_traders.followed_at ELSE now() END,
         copy_other_portfolios=CASE WHEN $5 THEN false ELSE followed_traders.copy_other_portfolios END`,
      [t.id, source, invoStatus, invoErr, !!opts.portfolioOnly]);
    if (blk && source === 'manual') await this.ctx.db.query('DELETE FROM blacklisted_traders WHERE trader_id=$1', [t.id]);
    await this.ctx.events.audit(actor, 'trader.follow', invoUserId, { source, invoStatus });
    try { await this.refreshStats(invoUserId); } catch { /* stats are best-effort */ }
    let username: string | null = (await this.ctx.db.query(`SELECT username FROM traders WHERE id=$1`, [t.id])).rows[0]?.username ?? null;
    if (this.ctx.invo) {
      // their name (when not known yet) and profile photo
      const u = await this.ctx.invo.getUser({ userId: invoUserId }).catch(() => null);
      if (u) await saveProfile(this.ctx.db, invoUserId, profileOf(u));
      if (!username && u?.username) { username = u.username; await this.upsertTrader(invoUserId, u.username); }
    }
    // notify only now, so the alert shows the username rather than the raw id
    if (!opts.quiet) {
      await this.ctx.events.notify('trader_followed',
        `👤 Now following ${traderLabel(username, invoUserId)}${source === 'auto' ? ' (auto-followed by discovery)' : source === 'invo' ? (opts.portfolioOnly ? ' (auto-imported: you watch their portfolio on Invo)' : ' (auto-imported: you follow them on Invo)') : ''}${invoStatus === 'failed' ? ` — Invo follow failed: ${invoErr}` : ''}`);
    }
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
    // "never unfollow on Invo": the Invo follow stays, and is marked so it is never removed later
    if (await this.keepInvoFollows()) {
      await this.ctx.db.query(`UPDATE followed_traders SET invo_follow_status='kept' WHERE trader_id=$1 AND invo_follow_status='ok'`, [traderId]);
    }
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
    // their followed portfolios stop with them
    for (const fp of (await this.ctx.db.query(`SELECT portfolio_id, title FROM followed_portfolios WHERE trader_id=$1 AND status='active'`, [traderId])).rows) {
      await this.unfollowPortfolio(traderId, fp.portfolio_id, actor);
      results.push(`stopped following portfolio "${fp.title ?? fp.portfolio_id}"`);
    }
    await this.maybeInvoUnfollow(traderId);
    await this.ctx.events.audit(actor, 'trader.unfollow', traderId, { policy, results });
    return { results };
  }

  private async keepInvoFollows() { return (await this.ctx.settings.getAll()).discovery.neverUnfollowOnInvo; }

  /**
   * Follows here everyone the Invo account follows who is not followed here yet (at most `max` per
   * run; the rest next time). Skipped: blacklisted traders, and traders you unfollowed here while the
   * Invo follow stayed (you stopped copying them on purpose). A trader the bot had already unfollowed
   * on Invo, whom you then followed again on Invo, is imported again.
   */
  async importInvoFollows(actor: string, max = 25) {
    const { traders } = await this.invoFollowing();
    const ids = traders.map(r => r.invoUserId);
    const invoStatus = new Map<string, string>((ids.length ? (await this.ctx.db.query(
      `SELECT t.invo_user_id, f.invo_follow_status FROM traders t JOIN followed_traders f ON f.trader_id=t.id WHERE t.invo_user_id = ANY($1)`, [ids])).rows : [])
      .map((r: any) => [r.invo_user_id, r.invo_follow_status]));
    const imported: string[] = []; const failed: { username: string; error: string }[] = [];
    let skippedUnfollowed = 0, skippedBlacklisted = 0, deferred = 0;
    for (const r of traders) {
      if (r.following) continue;
      if (r.blacklisted) { skippedBlacklisted++; continue; }
      if (r.unfollowedBefore && invoStatus.get(r.invoUserId) !== 'not_required') { skippedUnfollowed++; continue; }
      if (imported.length + failed.length >= max) { deferred++; continue; }
      try {
        const out = await this.follow(r.invoUserId, 'invo', actor, { alreadyOnInvo: true });
        if (!out.alreadyFollowing) imported.push(out.username ?? r.username);
      } catch (e) { failed.push({ username: r.username, error: errMsg(e) }); }
    }
    if (failed.length) {
      await this.ctx.events.system('invo_import_failed', 'warn',
        `Auto-import from Invo: could not follow ${failed.map(f => `@${f.username} (${f.error})`).join(', ')}`);
    }
    return { imported, failed, skippedUnfollowed, skippedBlacklisted, deferred };
  }

  /** Unfollow on Invo only once no copies remain (keeps exit signals flowing). */
  async maybeInvoUnfollow(traderId: string) {
    if (await this.keepInvoFollows()) return false;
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
  /** A trader's current Invo portfolios, which of them you follow, and whether other portfolios' posted trades are copied. */
  async portfolios(traderId: string) {
    const t = (await this.ctx.db.query(
      `SELECT t.invo_user_id, f.status, f.copy_other_portfolios FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id WHERE t.id=$1`, [traderId])).rows[0];
    if (!t) throw new Error('trader not found');
    if (!this.ctx.invo) throw new Error('Invo is not connected');
    const items = (await this.ctx.invo.getUserPortfolios(t.invo_user_id)).filter(p => !p?.ownerId || p.ownerId === t.invo_user_id);
    const fps = (await this.ctx.db.query(`SELECT * FROM followed_portfolios WHERE trader_id=$1`, [traderId])).rows;
    const view = (fp: any) => fp && fp.status === 'active'
      ? { following: true, followedAt: fp.followed_at, invoFollowStatus: fp.invo_follow_status as string | null, invoFollowError: fp.invo_follow_error as string | null, lastWatchedAt: fp.last_watched_at, source: fp.source as string }
      : { following: false, followedAt: null, invoFollowStatus: null, invoFollowError: null, lastWatchedAt: null, source: null };
    return {
      followingTrader: t.status === 'active',
      copyOtherPortfolios: t.copy_other_portfolios !== false,
      portfolios: items.map(p => {
        const assets: string[] = Array.isArray(p.openTrades?.assets) ? p.openTrades.assets.map(String) : [];
        return {
          id: String(p.id), title: String(p.title ?? '').trim(), type: p.type ?? null,
          openTrades: assets, openCount: Number(p.openTrades?.count ?? assets.length) || 0,
          closedPositions: p.closedPositions ?? null, winRate: p.winRate ?? null, plSnapshot: p.plSnapshot ?? null,
          ...view(fps.find(f => f.portfolio_id === String(p.id))),
        };
      }),
      // followed portfolios Invo no longer lists (deleted by the trader)
      missing: fps.filter(f => f.status === 'active' && !items.some(p => String(p.id) === f.portfolio_id))
        .map(f => ({ id: f.portfolio_id as string, title: f.title as string | null })),
    };
  }

  /**
   * Follow one of a followed trader's portfolios: it is read directly from Invo from now on, so its new
   * trades are copied even when the trader never posts them (trades already open in it are not copied).
   * Like following a trader, it is also followed on Invo; that part is best effort.
   * Live portfolios (the trader's real exchange account) are read from Invo's live position list.
   * imported: the portfolio as Invo's list of portfolios the Invo account watches gave it (owner
   * already checked); it is already followed on Invo, so no Invo call is made.
   */
  async followPortfolio(traderId: string, portfolioId: string, actor: string, opts: { imported?: any; quiet?: boolean } = {}) {
    const t = (await this.ctx.db.query(
      `SELECT t.invo_user_id, t.username, f.status FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id WHERE t.id=$1`, [traderId])).rows[0];
    if (!t) throw new Error('trader not found');
    if (t.status !== 'active') throw new Error('follow the trader before following their portfolios');
    if (!this.ctx.invo) throw new Error('Invo is not connected');
    const pf = opts.imported ?? (await this.ctx.invo.getUserPortfolios(t.invo_user_id))
      .find(p => String(p?.id) === portfolioId && (!p.ownerId || p.ownerId === t.invo_user_id));
    if (!pf || String(pf.id) !== portfolioId) throw new Error('Invo does not list that portfolio for this trader');
    const title = String(pf.title ?? '').trim() || 'portfolio';
    const type = typeof pf.type === 'string' && pf.type ? pf.type : null;
    const existing = (await this.ctx.db.query(`SELECT status FROM followed_portfolios WHERE portfolio_id=$1`, [portfolioId])).rows[0];
    if (existing?.status === 'active') return { following: true, alreadyFollowing: true, title };
    let invoStatus: 'ok' | 'failed' = 'ok';
    let invoErr: string | null = null;
    if (!opts.imported) {
      try { await this.ctx.invo.followPortfolio(portfolioId); } catch (e) { invoStatus = 'failed'; invoErr = errMsg(e); }
    }
    const source = opts.imported ? 'invo' : 'manual';
    await this.ctx.db.query(
      `INSERT INTO followed_portfolios(portfolio_id, trader_id, title, status, followed_at, invo_follow_status, invo_follow_error, portfolio_type, source)
       VALUES ($1,$2,$3,'active',now(),$4,$5,$6,$7)
       ON CONFLICT (portfolio_id) DO UPDATE SET trader_id=$2, title=$3, status='active', followed_at=now(), unfollowed_at=NULL,
         watch_baseline_at=NULL, last_watched_at=NULL, invo_follow_status=$4, invo_follow_error=$5, portfolio_type=$6, source=$7`,
      [portfolioId, traderId, title, invoStatus, invoErr, type, source]);
    await this.ctx.events.audit(actor, 'portfolio.follow', portfolioId, { traderId, title, type, source, invoStatus });
    if (!opts.quiet) {
      await this.ctx.events.notify('trader_followed',
        `📁 Now following ${traderLabel(t.username, t.invo_user_id)}'s ${type === 'live' ? 'live ' : ''}portfolio "${title}". Its new trades are copied even when they are never posted; trades already open in it are not copied.`);
    }
    return { following: true, title, type, invoFollowStatus: invoStatus, invoError: invoErr };
  }

  /** Every portfolio the Invo account watches ("Watching" in Invo's app), as Invo describes them. */
  private async invoWatchedPortfolios(meId: string): Promise<any[]> {
    const size = 20;
    const seen = new Map<string, any>();
    let since = 0;
    for (let page = 0; page < 25; page++) {
      const batch = await this.ctx.invo!.getFollowedPortfolios(meId, since, size);
      for (const x of batch) {
        const id = x.portfolio?.id != null ? String(x.portfolio.id) : '';
        if (id && !seen.has(id)) seen.set(id, x.portfolio);
      }
      if (batch.length < size) break;
      // next page: older than the last item, in whole seconds (as Invo's app asks)
      const next = Math.floor(Date.parse(String(batch[batch.length - 1].createdAt ?? '')) / 1000);
      if (!(next > 0) || (since > 0 && next >= since)) break; // no progress: stop rather than repeat a page
      since = next;
    }
    return [...seen.values()];
  }

  /**
   * Follows here every portfolio the Invo account watches that is not followed here yet (at most `max`
   * per run; the rest next time), paper and live alike. Its owner is followed too when needed, with only
   * their followed portfolios copied and no Invo follow made (whole traders come from the Invo-follows
   * import, which runs first). Skipped: blacklisted owners, portfolios and owners you
   * unfollowed here while the Invo follow stayed, and portfolio types the bot cannot read. One alert
   * sums up what was imported.
   */
  async importInvoWatchedPortfolios(actor: string, max = 25) {
    if (!this.ctx.invo) throw new Error('Invo credentials not configured (Settings → Connections)');
    const me = await this.ctx.invo.getCurrentUser();
    if (!me?.id) throw new Error('could not read your Invo account');
    const watched = await this.invoWatchedPortfolios(me.id);
    const ids = watched.map(p => String(p.id));
    const owners = [...new Set(watched.map(p => String(p.ownerId ?? p.owner?.id ?? '')).filter(Boolean))];
    const fps = new Map<string, any>((ids.length ? (await this.ctx.db.query(
      `SELECT portfolio_id, status, invo_follow_status, portfolio_type FROM followed_portfolios WHERE portfolio_id = ANY($1)`, [ids])).rows : [])
      .map((r: any) => [r.portfolio_id, r]));
    const traders = new Map<string, any>((owners.length ? (await this.ctx.db.query(
      `SELECT t.id AS trader_id, t.invo_user_id, f.status, f.invo_follow_status, (b.trader_id IS NOT NULL) AS blacklisted
         FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id LEFT JOIN blacklisted_traders b ON b.trader_id=t.id
        WHERE t.invo_user_id = ANY($1)`, [owners])).rows : []).map((r: any) => [r.invo_user_id, r]));

    const imported: { username: string; title: string; type: string; newTrader: boolean }[] = [];
    const failed: { username: string; title: string; error: string }[] = [];
    let alreadyFollowing = 0, skippedUnfollowed = 0, skippedBlacklisted = 0, deferred = 0;
    const unsupported: string[] = [];
    for (const p of watched) {
      const id = String(p.id);
      const ownerId = String(p.ownerId ?? p.owner?.id ?? '');
      const username = String(p.owner?.username ?? ownerId);
      const title = String(p.title ?? '').trim() || 'portfolio';
      const fp = fps.get(id);
      if (fp?.status === 'active') {
        alreadyFollowing++;
        if (!fp.portfolio_type && p.type) await this.ctx.db.query(`UPDATE followed_portfolios SET portfolio_type=$2 WHERE portfolio_id=$1`, [id, String(p.type)]);
        continue;
      }
      if (!ownerId) continue;
      if (p.type !== 'paper' && p.type !== 'live') { unsupported.push(`@${username} "${title}" (${String(p.type ?? 'unknown type')})`); continue; }
      const tr = traders.get(ownerId);
      if (tr?.blacklisted) { skippedBlacklisted++; continue; }
      // unfollowed here on purpose (the Invo follow stayed): left alone, like importInvoFollows
      if (fp && fp.invo_follow_status !== 'not_required') { skippedUnfollowed++; continue; }
      const onInvo = p.owner?.isFollowing === true;
      if (tr?.status === 'unfollowed' && !(tr.invo_follow_status === 'not_required' && onInvo)) { skippedUnfollowed++; continue; }
      if (imported.length + failed.length >= max) { deferred++; continue; }
      try {
        let traderId: string = tr?.status === 'active' ? tr.trader_id : '';
        let newTrader = false;
        if (!traderId) {
          // only the portfolios followed here are copied for them (the follows import covers whole traders)
          const out = await this.follow(ownerId, 'invo', actor, { alreadyOnInvo: onInvo, portfolioOnly: true, quiet: true });
          traderId = out.traderId; newTrader = !out.alreadyFollowing;
          traders.set(ownerId, { trader_id: traderId, invo_user_id: ownerId, status: 'active', blacklisted: false });
        }
        await this.followPortfolio(traderId, id, actor, { imported: p, quiet: true });
        imported.push({ username, title, type: p.type, newTrader });
      } catch (e) { failed.push({ username, title, error: errMsg(e) }); }
    }

    if (imported.length) {
      const list = imported.map(i => `@${i.username} "${i.title}"${i.type === 'live' ? ' (live)' : ''}`).join(', ');
      const only = imported.filter(i => i.newTrader).map(i => `@${i.username}`);
      await this.ctx.events.notify('trader_followed',
        `📁 Imported ${imported.length} portfolio${imported.length === 1 ? '' : 's'} you watch on Invo: ${list}. Their new trades are copied, even when never posted; trades already open in them are not copied.` +
        (only.length ? ` Also followed ${[...new Set(only)].join(', ')}: only the portfolios you follow are copied for them.` : ''));
    }
    if (failed.length) {
      await this.ctx.events.system('invo_import_failed', 'warn',
        `Auto-import of watched portfolios: could not follow ${failed.map(f => `@${f.username} "${f.title}" (${f.error})`).join(', ')}`);
    }
    return { imported, failed, alreadyFollowing, skippedUnfollowed, skippedBlacklisted, deferred, unsupported };
  }

  /** Stop following a portfolio. Copies already open keep following their exits. */
  async unfollowPortfolio(traderId: string, portfolioId: string, actor: string) {
    const fp = (await this.ctx.db.query(`SELECT * FROM followed_portfolios WHERE portfolio_id=$1 AND trader_id=$2`, [portfolioId, traderId])).rows[0];
    if (!fp || fp.status !== 'active') return { following: false, alreadyUnfollowed: true };
    await this.ctx.db.query(
      `UPDATE followed_portfolios SET status='unfollowed', unfollowed_at=now(), watch_baseline_at=NULL WHERE portfolio_id=$1`, [portfolioId]);
    let invoStatus: string | null = fp.invo_follow_status;
    if (fp.invo_follow_status === 'ok' && await this.keepInvoFollows()) {
      invoStatus = 'kept';
      await this.ctx.db.query(`UPDATE followed_portfolios SET invo_follow_status='kept' WHERE portfolio_id=$1`, [portfolioId]);
    } else if (fp.invo_follow_status === 'ok' && this.ctx.invo) {
      try {
        await this.ctx.invo.unfollowPortfolio(portfolioId);
        invoStatus = 'not_required';
        await this.ctx.db.query(`UPDATE followed_portfolios SET invo_follow_status='not_required', invo_follow_error=NULL WHERE portfolio_id=$1`, [portfolioId]);
      } catch (e) {
        await this.ctx.db.query(`UPDATE followed_portfolios SET invo_follow_error=$2 WHERE portfolio_id=$1`, [portfolioId, `unfollow on Invo failed: ${errMsg(e)}`]);
        await this.ctx.events.system('invo_unfollow_failed', 'warn', `Unfollowing portfolio "${fp.title ?? portfolioId}" on Invo failed: ${errMsg(e)}`);
      }
    }
    const open = Number((await this.ctx.db.query(
      `SELECT COUNT(*) AS c FROM positions p JOIN source_positions sp ON sp.id=p.source_position_id
        WHERE sp.portfolio_id=$1 AND p.status IN ('opening','open','closing','needs_review')`, [portfolioId])).rows[0].c);
    await this.ctx.events.audit(actor, 'portfolio.unfollow', portfolioId, { traderId, title: fp.title, invoStatus });
    return { following: false, title: fp.title as string | null, openCopies: open };
  }

  async updateCopySettings(traderId: string, patch: { copyEnabled?: boolean; override?: unknown; copyOtherPortfolios?: boolean }, actor: string) {
    if (patch.copyOtherPortfolios !== undefined) {
      await this.ctx.db.query('UPDATE followed_traders SET copy_other_portfolios=$2 WHERE trader_id=$1', [traderId, patch.copyOtherPortfolios]);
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
