import type { Ctx } from '../core/context.js';
import { parseTradePollItem } from '../invo/parse.js';
import { insertSignal } from './ingest.js';
import { errMsg } from '../lib/util.js';

/**
 * Safety net for missed feed posts: polls /dex/trade with the TRADER's baseShortId (the
 * original author documented that our own id returns 404) for each open copy, and emits
 * a close signal when Invo says the source trade is closed. Close signals are keyed per
 * source position, so feed + poll duplicates collapse to one event.
 */
export async function checkSourceExits(ctx: Ctx): Promise<{ checked: number; closesFound: number }> {
  if (!ctx.invo) return { checked: 0, closesFound: 0 };
  const rows = (await ctx.db.query(
    `SELECT DISTINCT ON (sp.id) sp.*, p.opened_at AS copy_opened_at
       FROM source_positions sp JOIN positions p ON p.source_position_id=sp.id
      WHERE sp.status='open' AND p.status IN ('open','needs_review') AND sp.base_short_id IS NOT NULL`)).rows;
  if (!rows.length) return { checked: 0, closesFound: 0 };
  let data: any;
  try {
    data = await ctx.invo.getTradeUpdates(rows.map(r => ({ baseShortId: r.base_short_id, mimicStartedAt: new Date(r.copy_opened_at).toISOString() })));
    await ctx.state.markSync('invo', true);
  } catch (e) {
    await ctx.state.markSync('invo', false, errMsg(e));
    throw e;
  }
  const items: any[] = data?.investments ?? data?.items ?? data?.data ?? (Array.isArray(data) ? data : []);
  let closes = 0;
  for (const it of items) {
    const p = parseTradePollItem(it);
    if (!p.baseShortId || p.closed !== true) continue;
    const sp = rows.find(r => r.base_short_id === p.baseShortId);
    if (!sp) continue;
    const id = await insertSignal(ctx.db, {
      postId: `trade_poll:${sp.base_short_id}`, updateId: null, invoUserId: sp.invo_user_id, username: null, portfolioId: sp.portfolio_id,
      baseId: sp.base_id, baseShortId: sp.base_short_id, coin: sp.coin, direction: sp.direction, leverage: null, entryPrice: null,
      closingPrice: p.closingPrice, size: 0, isOpen: false, verified: true, kind: 'close', signalTime: new Date(), raw: it,
    }, 'trade_poll');
    if (id) closes++;
  }
  return { checked: rows.length, closesFound: closes };
}
