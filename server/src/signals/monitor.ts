import { type Ctx, requireInvo } from '../core/context.js';
import { parseFeedPost } from '../invo/parse.js';
import { insertSignal } from './ingest.js';
import { errMsg } from '../lib/util.js';

const SEEN_KEY = 'feed_seen_posts';
const MAX_SEEN = 1000;

/**
 * Polls the Invo "following" feed. On each poll it pages backwards until it reaches a post it
 * has already seen (bounded), so posts published while the worker was down are recovered.
 * On the very first run every existing post is recorded as baseline (status 'ignored') so the
 * bot never copies stale history.
 */
export class FeedMonitor {
  constructor(private ctx: Ctx, private opts: { pageSize?: number; maxPages?: number } = {}) {}

  async poll(): Promise<{ newSignals: number; scanned: number; baseline: boolean }> {
    const invo = requireInvo(this.ctx);
    const seenList = (await this.ctx.state.get<string[]>(SEEN_KEY)) ?? null;
    const baseline = seenList === null;
    const seen = new Set(seenList ?? []);
    const pageSize = this.opts.pageSize ?? 50;
    const maxPages = baseline ? 1 : (this.opts.maxPages ?? 10);

    const collected: any[] = [];
    let firstPage: any[] = [];
    let cursor: string | null = null;
    let reachedSeen = false;
    try {
      for (let page = 0; page < maxPages && !reachedSeen; page++) {
        const data = await invo.getFeed('following', cursor, pageSize);
        const items: any[] = Array.isArray(data?.items) ? data.items : [];
        if (!items.length) break;
        if (page === 0) firstPage = items;
        for (const p of items) {
          const id = p?.id != null ? String(p.id) : null;
          if (!id) continue;
          if (seen.has(id)) { reachedSeen = true; break; }
          collected.push(p);
        }
        cursor = items[items.length - 1]?.id != null ? String(items[items.length - 1].id) : null;
        if (!cursor || items.length < pageSize) break;
      }
      await this.ctx.state.markSync('feed', true);
    } catch (e) {
      await this.ctx.state.markSync('feed', false, errMsg(e));
      throw e;
    }
    if (!reachedSeen && !baseline && collected.length >= pageSize * maxPages) {
      await this.ctx.events.system('feed_gap', 'warn', `Feed backfill hit the ${maxPages}-page limit; older posts may have been missed. Source-exit checks will still catch missed closes.`);
    }

    // oldest first so signal ids follow source chronology
    let created = 0;
    for (const post of collected.reverse()) {
      seen.add(String(post.id));
      const parsed = parseFeedPost(post);
      if (!parsed.ok) {
        if (parsed.tradeRelated) await this.ctx.events.system('signal_unparseable', 'warn', `Unparseable trade post ${post.id}: ${parsed.reason}`);
        continue;
      }
      const id = await insertSignal(this.ctx.db, parsed.signal, baseline ? 'backfill' : 'feed',
        baseline ? { status: 'ignored', reason: 'pre-existing post at first start (baseline)' } : {});
      if (id !== null && !baseline) created++;
      if (id !== null && baseline) await this.recordBaselineSource(parsed.signal);
    }
    // Invo marks a close on the trade's ORIGINAL post (update.isOpen=false, closingPrice, closedAt);
    // no new post appears. Re-check already-seen posts on the first page for closes of positions
    // we still track. Close signals are keyed per baseId, so repeats collapse to one.
    if (!baseline) {
      for (const post of firstPage) {
        if (post?.update?.isOpen !== false || collected.includes(post)) continue;
        const parsed = parseFeedPost(post);
        if (!parsed.ok || parsed.signal.kind !== 'close') continue;
        const open = (await this.ctx.db.query(`SELECT 1 FROM source_positions WHERE base_id=$1 AND status='open'`, [parsed.signal.baseId])).rows[0];
        if (!open) continue;
        const id = await insertSignal(this.ctx.db, parsed.signal, 'feed');
        if (id !== null) created++;
      }
    }
    const list = [...seen];
    await this.ctx.state.set(SEEN_KEY, list.slice(Math.max(0, list.length - MAX_SEEN)));
    return { newSignals: created, scanned: collected.length, baseline };
  }

  /** Baseline posts still teach us which source positions are already open (never copied). */
  private async recordBaselineSource(s: import('../invo/parse.js').ParsedFeedSignal) {
    const t = (await this.ctx.db.query('SELECT id FROM traders WHERE invo_user_id=$1', [s.invoUserId])).rows[0];
    if (!t) return;
    await this.ctx.db.query(
      `INSERT INTO source_positions(trader_id, invo_user_id, portfolio_id, base_id, base_short_id, initial_update_id, coin, direction, leverage, entry_price, last_size, status, opened_at, closed_at, closing_price, last_raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT (base_id) DO NOTHING`,
      [t.id, s.invoUserId, s.portfolioId, s.baseId, s.baseShortId, s.updateId, s.coin, s.direction, s.leverage, s.entryPrice, s.size,
        s.kind === 'close' ? 'closed' : 'open', s.signalTime, s.kind === 'close' ? s.signalTime : null, s.closingPrice, JSON.stringify(s.raw)]);
  }
}
