import { num, str, toDate } from '../lib/util.js';

/**
 * Parsing of Invo feed posts into source trade events.
 * Field mapping is taken from the original monitor.ts / README (verified against real
 * payloads by the original author). Anything missing a REQUIRED field is not traded.
 */
export interface ParsedFeedSignal {
  postId: string;
  updateId: string | null;
  invoUserId: string;
  username: string | null;
  portfolioId: string | null;
  baseId: string;
  baseShortId: string | null;
  coin: string;
  direction: 'long' | 'short';
  leverage: number | null;
  entryPrice: number | null;
  closingPrice: number | null;
  /** source position size, when the post carries one (units as provided by Invo: coin units) */
  size: number | null;
  isOpen: boolean;
  verified: boolean;
  /** 'close' when the source position is closed; otherwise 'active' (open/increase/reduce resolved later against stored state) */
  kind: 'close' | 'active';
  signalTime: Date | null;
  raw: unknown;
}

export type ParseResult = { ok: true; signal: ParsedFeedSignal } | { ok: false; reason: string; tradeRelated: boolean };

/** Invo tickers may carry a -PERP suffix; Hyperliquid uses the bare name. */
export function normalizeCoin(t: string): string {
  return t.trim().replace(/-PERP$/i, '').replace(/-USD[CT]?$/i, '');
}

export function parseFeedPost(post: any): ParseResult {
  if (!post || typeof post !== 'object') return { ok: false, reason: 'not an object', tradeRelated: false };
  const u = post.update;
  if (!u || typeof u !== 'object' || !u.ticker) return { ok: false, reason: 'not a trade post', tradeRelated: false };
  const postId = str(post.id);
  if (!postId) return { ok: false, reason: 'missing post id', tradeRelated: true };
  const baseId = str(u.baseId);
  if (!baseId) return { ok: false, reason: 'missing update.baseId (cannot identify source position)', tradeRelated: true };
  const invoUserId = str(u.owner?.id) ?? str(post.owner?.id);
  if (!invoUserId) return { ok: false, reason: 'missing owner id', tradeRelated: true };
  if (typeof u.directionLong !== 'boolean') return { ok: false, reason: 'missing/invalid directionLong', tradeRelated: true };
  const coin = normalizeCoin(String(u.ticker));
  if (!coin) return { ok: false, reason: 'empty ticker', tradeRelated: true };

  const closingPrice = num(u.closingPrice);
  const isOpen = u.isOpen === true;
  // closed when explicitly not open. (Original code also required closingPrice; we accept
  // isOpen===false alone as a close because missing a close is worse than a redundant one —
  // closes are idempotent per baseId.)
  const kind: 'close' | 'active' = u.isOpen === false ? 'close' : 'active';

  return {
    ok: true,
    signal: {
      postId,
      updateId: str(u.id) ?? str(u.updateId),
      invoUserId,
      username: str(u.owner?.username) ?? str(post.owner?.username),
      portfolioId: str(u.portfolio?.id),
      baseId,
      baseShortId: str(u.baseShortId),
      coin,
      direction: u.directionLong ? 'long' : 'short',
      leverage: num(u.leverage),
      entryPrice: num(u.entryPrice),
      closingPrice,
      size: num(u.entrySize) ?? num(u.size) ?? num(u.quantity),
      isOpen,
      verified: u.verifiedTrade === true,
      kind,
      // a close is stamped on the original post: its time is closedAt, not the post's creation
      signalTime: (kind === 'close' ? toDate(u.closedAt) : null) ?? toDate(post.createdAt) ?? toDate(u.updatedAt) ?? toDate(u.createdAt) ?? toDate(post.date),
      raw: post,
    },
  };
}

/**
 * Idempotency key for a source event. Closes are keyed per source position so the same
 * close seen via feed, trade polling or backfill is processed exactly once.
 */
export function sourceEventKey(s: Pick<ParsedFeedSignal, 'kind' | 'baseId' | 'postId'>): string {
  return s.kind === 'close' ? `close:${s.baseId}` : `post:${s.postId}`;
}

/**
 * Parse a /dex/trade item defensively. Returns `closed=true` only when the payload
 * unambiguously says the source position is closed.
 */
export function parseTradePollItem(item: any): { baseShortId: string | null; closed: boolean | null; closingPrice: number | null; size: number | null } {
  if (!item || typeof item !== 'object') return { baseShortId: null, closed: null, closingPrice: null, size: null };
  const src = item.update ?? item.trade ?? item;
  // Real /dex/trade reply: { investmentBaseShortId, updates: [{ updateType: 'close', details: { closePrice, reasonClosed } }] }
  const updates: any[] = Array.isArray(item.updates) ? item.updates : [];
  const closeUpdate = updates.find(u => u?.updateType === 'close');
  const isOpen = src.isOpen;
  return {
    baseShortId: str(item.investmentBaseShortId) ?? str(item.baseShortId) ?? str(src.baseShortId),
    closed: closeUpdate ? true : isOpen === false ? true : isOpen === true ? false : null,
    closingPrice: num(closeUpdate?.details?.closePrice) ?? num(src.closingPrice),
    size: num(src.entrySize) ?? num(src.size),
  };
}
