/**
 * In-memory fake of the Invo endpoints used by the app, served through the REAL InvoClient
 * via an injected fetch. Response shapes follow the original repository's usage and, for the user
 * search/lookup/portfolio endpoints, responses observed from the real API.
 */
function jwt(payload: object) {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b(payload)}.sig`;
}

export class FakeInvo {
  refreshToken: string | null = jwt({ expires: Math.floor(Date.now() / 1000) + 300 * 86400 });
  refreshRejected = false;
  accessTtlSec = 600;
  feed: any[] = [];          // newest first
  portfolios: any[] = [];
  honourUserFilter = false;
  /** Known users for search/get_user. When `identityUsers` is true (default), any unknown name or id
   *  resolves to a user whose id equals that name, so simple test ids like 'alice' keep working. */
  users: { id: string; username: string; name?: string; verified?: boolean; ownerAvatarUrl?: string | null; ownerAvatarColor?: string }[] = [];
  identityUsers = true;
  /** The signed-in account and the users it follows on Invo (for the "import from Invo" feature). */
  me = { id: 'me-id', username: 'me' };
  invoFollowing: { id: string; username: string; name?: string; verified?: boolean; ownerAvatarUrl?: string | null; ownerAvatarColor?: string }[] = [];
  /** profile photo fields put on each post's owner, by trader id */
  profiles: Record<string, { ownerAvatarUrl: string | null; ownerAvatarColor: string }> = {};
  tradeStatus: Record<string, any> = {};
  /** baseShortId → portfolio id, as /dex/trade reports it (even when the post omits the portfolio) */
  tradePortfolio: Record<string, string> = {};
  /** portfolio id → its trades, open and closed (what investments/get_investments lists), posted or not */
  investments = new Map<string, any[]>();
  /** portfolio follows made on "Invo" */
  followedPortfolios = new Set<string>();
  /**
   * Portfolios the signed-in account watches, most recently followed first, as
   * portfolios/get_users_followed_portfolios lists them ({ portfolio, createdAt }).
   */
  watched: { portfolio: any; createdAt: string }[] = [];
  /** live portfolio id → its positions, open and closed (what the /dex/portfolio/position list shows) */
  live = new Map<string, any[]>();
  /** the live list's sync state (real values: pending, syncing, ready, failed) */
  liveSync = 'ready';
  calls: { path: string; body: any; query?: string }[] = [];
  refreshCalls = 0;
  failPaths = new Map<string, number>(); // path → HTTP status to return
  /** what /app_requires_upgrade answers */
  upgrade = { forceUpgrade: false, recommendUpgrade: false };
  /** headers of the most recent request */
  lastHeaders: Record<string, string> = {};
  private seq = 0;

  fetch = async (url: any, init?: any): Promise<Response> => {
    const u = new URL(String(url));
    const path = u.pathname;
    const body = init?.body ? JSON.parse(init.body) : undefined;
    this.calls.push({ path, body, ...(u.search ? { query: u.search } : {}) });
    this.lastHeaders = { ...(init?.headers ?? {}) };
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/v1_0/auth/refresh_token') {
      this.refreshCalls++;
      if (this.refreshRejected) return json({ error: 'invalid' }, 401);
      return json({ accessToken: jwt({ expires: Math.floor(Date.now() / 1000) + this.accessTtlSec, n: this.refreshCalls }) });
    }
    const auth = String(init?.headers?.Authorization ?? '');
    if (!auth.startsWith('Bearer ')) return json({ error: 'unauthorized' }, 401);
    const fail = this.failPaths.get(path);
    if (fail) return json({ error: 'boom' }, fail);
    // live portfolios (GET, served from the API root): reply shapes observed from the real API 2026-12-10
    const liveList = /^\/dex\/portfolio\/position\/([^/]+)\/list$/.exec(path);
    if (liveList) {
      const limit = Number(u.searchParams.get('limit') ?? 20);
      if (limit > 100) return json({ success: false, error: { message: 'Query validation failed' } }, 400);
      const isOpen = u.searchParams.get('isOpen') === 'true';
      const all = (this.live.get(liveList[1]) ?? []).filter(x => x.isOpen === isOpen);
      // the real open list came back whole whatever the limit; closed ones page with a cursor
      const start = Number(u.searchParams.get('cursor') ?? 0);
      const positions = isOpen ? all : all.slice(start, start + limit);
      const nextCursor = !isOpen && start + limit < all.length ? String(start + limit) : null;
      return json({ success: true, data: { portfolioId: liveList[1], pnlUnit: 'cash', isOpen, positions: positions.map(({ __owner, ...x }: any) => x), nextCursor, sync: this.liveSync } });
    }
    const livePos = /^\/dex\/portfolio\/position\/([^/]+)\/([^/]+)$/.exec(path);
    if (livePos) {
      const position = (this.live.get(livePos[1]) ?? []).find(x => x.id === livePos[2]);
      if (!position) return json({ success: false, error: { message: 'Position not found' } }, 404);
      const { __owner, ...rest } = position;
      return json({ success: true, data: { portfolioId: livePos[1], pnlUnit: 'cash', ownerUserId: __owner, position: rest } });
    }
    switch (path) {
      case '/v1_0/app_requires_upgrade': return json({ ...this.upgrade });
      case '/v1_0/posts/get_feed': {
        const { lastPostId, itemLimit } = body.params;
        const filter = body.filter.filter;
        const src = filter === 'following' ? this.feed : this.feed;
        const start = lastPostId ? src.findIndex(p => p.id === lastPostId) + 1 : 0;
        return json({ items: src.slice(start, start + itemLimit) });
      }
      case '/v1_0/trending/get_portfolios_pl': {
        // Real Invo was observed to ignore `userId` and return the general list; model that by default.
        if (body.filter === 'user' && this.honourUserFilter) return json({ items: this.portfolios.filter(p => p.ownerId === body.userId) });
        return json({ items: this.portfolios });
      }
      case '/v1_0/search/users': {
        const q = String(body.query ?? '').toLowerCase();
        return json({ success: true, error: null, users: this.users.filter(x => x.username.toLowerCase().includes(q) || (x.name ?? '').toLowerCase().includes(q)), processingTimeMs: 1 });
      }
      case '/v1_0/users/get_user': {
        if (body === undefined) return json({ success: true, error: null, user: this.me }); // GET → current user
        const found = body.usersUsername != null
          ? this.users.find(x => x.username.toLowerCase() === String(body.usersUsername).toLowerCase())
          : this.users.find(x => x.id === body.userId);
        const key = body.usersUsername ?? body.userId;
        const user = found ?? (this.identityUsers && key ? { id: key, username: key } : null);
        return user ? json({ success: true, error: null, user }) : json({ success: false, error: { msg: 'User not found' } }, 404);
      }
      case '/v1_0/users/get_following': {
        if (body.userId !== this.me.id) return json({ success: true, error: null, page: body.params.page, size: body.params.size, following: [] });
        const { page, size } = body.params;
        return json({ success: true, error: null, page, size, following: this.invoFollowing.slice((page - 1) * size, page * size) });
      }
      case '/v1_0/portfolios/v2/get_users_portfolios': {
        // this endpoint DOES scope to the user, but omits percentChange / liquidated / followerCount
        const strip = ({ percentChange, liquidated, followerCount, currentWinStreak, ...rest }: any) => rest;
        return json({ portfolios: this.portfolios.filter(p => p.ownerId === body.userId).map(strip) });
      }
      case '/v1_0/portfolios/get_users_followed_portfolios': {
        if (body.userId !== this.me.id) return json({ savedPortfolios: [] });
        const { sinceTimestamp, size } = body.params;
        const list = this.watched.filter(x => !sinceTimestamp || Date.parse(x.createdAt) < sinceTimestamp * 1000);
        return json({ savedPortfolios: list.slice(0, size) });
      }
      case '/v1_0/users/follow': case '/v1_0/users/unfollow': return json({ success: true });
      case '/v1_0/portfolios/follow': this.followedPortfolios.add(body.objectId); return json({ success: true });
      case '/v1_0/portfolios/unfollow': this.followedPortfolios.delete(body.objectId); return json({ success: true });
      // real reply (observed 2026-12-09): { success, error, investmentsTicker: [...trades...], investmentsBusiness, ... }
      case '/v1_0/investments/get_investments': {
        const { page, size } = body.params;
        const list = (this.investments.get(body.portfolioId) ?? []).filter(i => i.isOpen === body.isOpen);
        return json({ success: true, error: null, investmentsTicker: list.slice((page - 1) * size, page * size), investmentsBusiness: null, investmentsMaterial: null, investmentsProperty: null });
      }
      // Reply shapes as Invo's web app parses them: { positionRecordId, eventId, cloids, oids } / { status }.
      case '/dex/position/create': return json(this.record(`rec${++this.seq}`, [body.submission]));
      case '/dex/position/update': return json(this.record(body.baseShortId ?? 'rec?', body.submissions));
      case '/dex/position/close': return json(this.record(body.baseShortId ?? 'rec?', [body.submission]));
      case '/dex/mimic/copy': return json({ status: 'ok' });
      // real reply shape (observed 2026-12-09): { success, data: [{ investmentBaseShortId, updates: [{ updateType, details }] }] }
      case '/dex/trade': return json({ success: true, data: body.investments.map((i: any) => {
        const st = this.tradeStatus[i.baseShortId];
        const closed = st && st.isOpen === false;
        return { investmentBaseShortId: i.baseShortId, portfolioId: this.tradePortfolio[i.baseShortId] ?? null, updates: closed
          ? [{ updateType: 'close', updatedAt: new Date().toISOString(), details: { closePrice: st.closingPrice ?? null, reasonClosed: 'user_closed' } }]
          : [] };
      }) });
      case '/dex/account/ready': return json({ data: { status: 'ready' } });
      default: return json({ error: 'not found' }, 404);
    }
  };

  private record(positionRecordId: string, subs: any[]) {
    const cloids = subs.flatMap(x => (x?.hlOrder?.orders ?? []).map((o: any) => o.c)).filter(Boolean);
    const oids = subs.flatMap(x => (x?.hlResponse?.response?.data?.statuses ?? []).map((st: any) => st.filled?.oid ?? st.resting?.oid)).filter((o: any) => o != null);
    return { positionRecordId, eventId: `evt${this.seq}-${this.calls.length}`, cloids, oids };
  }

  private postSeq = 0;
  /** Publish a trade post (prepends: feed is newest-first). */
  post(u: { trader?: string; coin?: string; long?: boolean; lev?: number; entry?: number; size?: number | null; open?: boolean; closing?: number; baseId: string; verified?: boolean; at?: Date;
    /** portfolio id (default pf-<trader>); showPortfolio:false omits it from the post, like posts from a deleted portfolio */
    portfolio?: string; portfolioTitle?: string; showPortfolio?: boolean }) {
    const id = `post${++this.postSeq}`;
    const owner = { id: u.trader ?? 'trader1', username: u.trader ?? 'trader1', ...(this.profiles[u.trader ?? 'trader1'] ?? {}) };
    const pfId = u.portfolio ?? `pf-${owner.id}`;
    this.tradePortfolio[`src-${u.baseId}`] = pfId;
    // the trade also shows in its portfolio's trade list (first post of a trade creates it there)
    if (u.open !== false && !this.findInvestment(u.baseId)) {
      this.invest({ trader: owner.id, portfolio: pfId, portfolioTitle: u.portfolioTitle, baseId: u.baseId, coin: u.coin, long: u.long, lev: u.lev, entry: u.entry, size: u.size ?? 1, at: u.at });
    } else if (u.open === false) {
      const inv = this.findInvestment(u.baseId);
      if (inv) Object.assign(inv, { isOpen: false, closingPrice: u.closing ?? 141 });
    }
    this.feed.unshift({
      id, createdAt: (u.at ?? new Date()).toISOString(), owner,
      update: {
        id: `upd-${id}`, ticker: u.coin ?? 'SOL', directionLong: u.long ?? true, leverage: u.lev ?? 5, entryPrice: u.entry ?? 140,
        closingPrice: u.open === false ? (u.closing ?? 141) : null, isOpen: u.open ?? true, verifiedTrade: u.verified ?? true,
        baseId: u.baseId, baseShortId: `src-${u.baseId}`, owner,
        ...(u.showPortfolio === false ? {} : { portfolio: { id: pfId, ...(u.portfolioTitle ? { title: u.portfolioTitle } : {}) } }),
        ...(u.size === null ? {} : { entrySize: u.size ?? 1 }),
      },
    });
    return id;
  }

  /**
   * Close a trade the way real Invo does: the trade's ORIGINAL post is updated in place
   * (isOpen=false, closingPrice, closedAt). No new post is published.
   */
  closeInPlace(baseId: string, closing = 141, at = new Date()) {
    const post = this.feed.find(p => p.update?.baseId === baseId);
    if (!post) throw new Error(`no post for ${baseId}`);
    Object.assign(post.update, { isOpen: false, closingPrice: closing, closedAt: at.toISOString() });
    const inv = this.findInvestment(baseId);
    if (inv) Object.assign(inv, { isOpen: false, closingPrice: closing, closedAt: at.toISOString() });
  }

  findInvestment(baseId: string): any | null {
    for (const list of this.investments.values()) { const i = list.find(x => x.baseId === baseId); if (i) return i; }
    return null;
  }

  /**
   * A trade in a portfolio WITHOUT a feed post (Invo notifies the trader's followers, but the feed has
   * nothing). Only investments/get_investments shows it.
   */
  invest(u: { trader?: string; portfolio?: string; portfolioTitle?: string; baseId: string; coin?: string; long?: boolean; lev?: number; entry?: number; size?: number; at?: Date }) {
    const owner = { id: u.trader ?? 'trader1', username: u.trader ?? 'trader1', ...(this.profiles[u.trader ?? 'trader1'] ?? {}) };
    const pfId = u.portfolio ?? `pf-${owner.id}`;
    const at = (u.at ?? new Date()).toISOString();
    const inv = {
      id: `inv-${u.baseId}`, baseId: u.baseId, baseShortId: `src-${u.baseId}`, ticker: u.coin ?? 'SOL', name: u.coin ?? 'SOL',
      directionLong: u.long ?? true, leverage: u.lev ?? 5, entryPrice: u.entry ?? 140, entrySize: u.size ?? 1, isOpen: true,
      verifiedTrade: true, createdAt: at, updatedAt: at, owner, portfolio: { id: pfId, ...(u.portfolioTitle ? { title: u.portfolioTitle } : {}) },
    };
    this.tradePortfolio[inv.baseShortId] = pfId;
    this.investments.set(pfId, [...(this.investments.get(pfId) ?? []), inv]);
    return inv;
  }

  /** Change a trade's size in place (as Invo shows after the trader adds to it), with no post. */
  resizeInvestment(baseId: string, size: number, at = new Date()) {
    const inv = this.findInvestment(baseId);
    if (!inv) throw new Error(`no trade ${baseId}`);
    Object.assign(inv, { entrySize: size, updatedAt: at.toISOString() });
  }

  /**
   * The signed-in account starts watching a portfolio (newest first). `followsOwner`: the account also
   * follows its owner (Invo sends the owner with isFollowing).
   */
  watch(p: { id: string; title: string; owner: string; type?: string; followsOwner?: boolean }, at = new Date()) {
    const portfolio = {
      id: p.id, title: p.title, type: p.type ?? 'paper', ownerId: p.owner, active: true,
      owner: { id: p.owner, username: p.owner, isFollowing: p.followsOwner ?? false },
    };
    this.watched = [{ portfolio, createdAt: at.toISOString() }, ...this.watched]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return portfolio;
  }

  private livePosition(id: string) {
    for (const list of this.live.values()) { const x = list.find(p => p.id === id); if (x) return x; }
    throw new Error(`no live position ${id}`);
  }

  /** A position opens in a live portfolio (the trader's real exchange account). */
  liveOpen(u: { portfolio: string; owner?: string; id: string; coin?: string; side?: 'long' | 'short'; lev?: number; entry?: number; size?: number; at?: Date }) {
    const pos = {
      id: u.id, shortId: `s-${u.id}`, assetSymbol: u.coin ?? 'SOL', side: u.side ?? 'long', leverage: u.lev ?? 5, marginMode: 'cross',
      entryPx: String(u.entry ?? 140), markPx: String(u.entry ?? 140), exitPx: null,
      pnl: { net: { pct: '0', cash: '0' } }, holdTimeSeconds: null,
      size: { pct: '1', cash: String((u.size ?? 1) * (u.entry ?? 140)), coin: String(u.size ?? 1) },
      openedAt: (u.at ?? new Date()).toISOString(), closedAt: null, isOpen: true, closeReason: null, takeProfitPx: null, stopLossPx: null,
      __owner: u.owner ?? 'trader1',
    };
    this.live.set(u.portfolio, [...(this.live.get(u.portfolio) ?? []), pos]);
    return pos;
  }

  /** The trader adds to or trims an open live position (same position, new size). */
  liveResize(id: string, size: number) { this.livePosition(id).size.coin = String(size); }

  /** The trader closes a live position: it leaves the open list and its record carries the exit. */
  liveClose(id: string, exit = 141, at = new Date()) {
    Object.assign(this.livePosition(id), { isOpen: false, exitPx: String(exit), closedAt: at.toISOString(), closeReason: 'manual', size: { pct: '0', cash: '0', coin: '0' } });
  }

  /** Invo loses a position altogether (neither listed nor found). */
  liveForget(id: string) {
    for (const [pf, list] of this.live) this.live.set(pf, list.filter(p => p.id !== id));
  }

  /** Close a trade that was never posted: it leaves its portfolio's open list and /dex/trade reports the close. */
  closeInvestment(baseId: string, closing = 141, at = new Date()) {
    const inv = this.findInvestment(baseId);
    if (!inv) throw new Error(`no trade ${baseId}`);
    Object.assign(inv, { isOpen: false, closingPrice: closing, closedAt: at.toISOString() });
    this.tradeStatus[inv.baseShortId] = { isOpen: false, closingPrice: closing };
  }
}
