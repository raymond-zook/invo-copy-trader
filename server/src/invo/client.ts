import { errMsg } from '../lib/util.js';
import { scrubSecrets } from '../lib/logger.js';

/**
 * Invo REST client. Ported from the original src/invo-client.ts — same base URL, headers,
 * endpoints and body shapes (all reverse-engineered by the original author; none added).
 * Changes vs original:
 *  - instance-based (no module globals), injectable fetch for tests
 *  - request timeouts, HTTP status checks on GET, typed errors
 *  - refresh-token expiry detection surfaced as InvoAuthError (→ user alert)
 *  - secrets scrubbed from error messages
 */
export interface InvoUserSummary {
  id: string; username: string; name?: string | null; verified?: boolean; isPrivate?: boolean;
  ownerAvatarUrl?: string | null; ownerAvatarColor?: string | null; isFollower?: boolean;
}
export interface InvoUser extends InvoUserSummary {
  bio?: string | null; followersCount?: number; followingCount?: number; isFollowing?: boolean;
  isMasterTrader?: boolean; createdAt?: string; active?: boolean;
}

export class InvoApiError extends Error {
  constructor(message: string, readonly status: number, readonly path: string) { super(message); }
}
export class InvoAuthError extends Error {
  constructor(message: string, readonly reason: 'missing' | 'expired' | 'rejected') { super(message); }
}

export interface InvoCredentialHooks {
  getRefreshToken(): Promise<string | null>;
  /** called after a successful refresh so the access token can be cached (encrypted) */
  onAccessToken?(token: string, expiresAt: Date | null): Promise<void> | void;
  /** called when the refresh token is rejected/expired → user must re-authenticate */
  onAuthFailure?(err: InvoAuthError): Promise<void> | void;
}

export interface InvoClientOptions {
  baseUrl: string;
  appVersion: string;
  /** x-app-release and x-app-build-number, as Invo's web app sends them; left out when empty */
  appRelease?: string;
  appBuildNumber?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  initialAccessToken?: string | null;
}

/** An Invo id placed in a URL path: ids are UUID-like, anything else is refused rather than encoded into a different path. */
function pathId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error(`invalid Invo id: ${JSON.stringify(String(id).slice(0, 40))}`);
  return id;
}

export function decodeJwtPayload(jwt: string): Record<string, any> | null {
  try {
    const part = jwt.replace(/^Bearer\s+/, '').split('.')[1];
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Invo JWTs use `expires` (seconds); standard `exp` accepted too. */
export function jwtExpiry(jwt: string): Date | null {
  const p = decodeJwtPayload(jwt);
  const s = p?.expires ?? p?.exp;
  return typeof s === 'number' ? new Date(s * 1000) : null;
}

export class InvoClient {
  private accessToken: string | null;
  private refreshing: Promise<boolean> | null = null;
  private fetchImpl: typeof fetch;
  lastSuccessAt: Date | null = null;

  constructor(private opts: InvoClientOptions, private creds: InvoCredentialHooks) {
    this.accessToken = opts.initialAccessToken ?? null;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private headers(token?: string): Record<string, string> {
    const h: Record<string, string> = { 'x-app-version': this.opts.appVersion };
    if (this.opts.appRelease) h['x-app-release'] = this.opts.appRelease;
    if (this.opts.appBuildNumber) h['x-app-build-number'] = this.opts.appBuildNumber;
    h['x-platform'] = 'web';
    if (token) h.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
    return h;
  }

  /** GET /v1_0/auth/refresh_token with the refresh token as bearer → { accessToken } */
  async refreshAccessToken(): Promise<boolean> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const rt = await this.creds.getRefreshToken();
      if (!rt) {
        const err = new InvoAuthError('No Invo refresh token configured', 'missing');
        await this.creds.onAuthFailure?.(err);
        throw err;
      }
      const exp = jwtExpiry(rt);
      if (exp && exp.getTime() < Date.now()) {
        const err = new InvoAuthError(`Invo refresh token expired on ${exp.toISOString()}`, 'expired');
        await this.creds.onAuthFailure?.(err);
        throw err;
      }
      const resp = await this.fetchImpl(`${this.opts.baseUrl}/v1_0/auth/refresh_token`, {
        method: 'GET', headers: this.headers(rt), signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
      if (resp.status === 401 || resp.status === 403) {
        const err = new InvoAuthError(`Invo refresh token rejected (HTTP ${resp.status})`, 'rejected');
        await this.creds.onAuthFailure?.(err);
        throw err;
      }
      if (resp.status !== 200) throw new InvoApiError(`Invo refresh failed: HTTP ${resp.status}`, resp.status, '/v1_0/auth/refresh_token');
      const data: any = await resp.json().catch(() => null);
      if (!data?.accessToken || typeof data.accessToken !== 'string') {
        throw new InvoApiError('Invo refresh returned no accessToken', resp.status, '/v1_0/auth/refresh_token');
      }
      this.accessToken = `Bearer ${data.accessToken}`;
      await this.creds.onAccessToken?.(this.accessToken, jwtExpiry(data.accessToken));
      return true;
    })();
    try { return await this.refreshing; } finally { this.refreshing = null; }
  }

  async ensureToken(): Promise<void> {
    if (this.accessToken) {
      const exp = jwtExpiry(this.accessToken);
      if (exp && exp.getTime() - Date.now() > 30_000) return;
      if (!exp) return; // undecodable but present: try it, 401 path will refresh
    }
    await this.refreshAccessToken();
  }

  private parseBody(text: string): unknown {
    try { return JSON.parse(text); } catch { /* fallthrough */ }
    // Some Invo responses are base64-encoded JSON (observed by original author)
    try { return JSON.parse(Buffer.from(text, 'base64').toString('utf8')); } catch { return text; }
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown, retried = false): Promise<any> {
    await this.ensureToken();
    let resp: Response;
    try {
      resp = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
        method,
        headers: { ...this.headers(this.accessToken!), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
    } catch (e) {
      throw new InvoApiError(`Invo ${path} network error: ${errMsg(e)}`, 0, path);
    }
    const text = await resp.text();
    const data = this.parseBody(text);
    if (resp.status === 401 && !retried) {
      await this.refreshAccessToken();
      return this.request(method, path, body, true);
    }
    if (resp.status >= 400) {
      throw new InvoApiError(scrubSecrets(`Invo ${path} ${resp.status}: ${JSON.stringify(data).slice(0, 400)}`), resp.status, path);
    }
    this.lastSuccessAt = new Date();
    return data;
  }

  post(path: string, body: unknown) { return this.request('POST', path, body); }
  get(path: string) { return this.request('GET', path); }

  /**
   * The check Invo's own app makes at start (POST /app_requires_upgrade { appVersion }, from
   * app.invoapp.com/main.dart.js): must this app version upgrade, or is an upgrade recommended?
   */
  async appRequiresUpgrade(appVersion = this.opts.appVersion): Promise<{ forceUpgrade: boolean; recommendUpgrade: boolean }> {
    const path = '/v1_0/app_requires_upgrade';
    const r: any = await this.post(path, { appVersion });
    if (typeof r?.forceUpgrade !== 'boolean' || typeof r?.recommendUpgrade !== 'boolean') {
      throw new InvoApiError('Invo app_requires_upgrade: unexpected reply', 200, path);
    }
    return { forceUpgrade: r.forceUpgrade, recommendUpgrade: r.recommendUpgrade };
  }

  // ── Discovery ──
  discoverTraders(filter: 'trending' | 'all' | 'user', page = 1, size = 50, userId?: string) {
    const body: any = { filter, params: { page, size } };
    if (userId) body.userId = userId;
    return this.post('/v1_0/trending/get_portfolios_pl', body);
  }
  getTrendingUsers(page = 1, size = 25) {
    return this.post('/v1_0/trending/get_users', { filter: 'trending', params: { page, size } });
  }
  getFeed(filter: 'trending' | 'following' | 'all', lastPostId: string | null = null, itemLimit = 50) {
    return this.post('/v1_0/posts/get_feed', { filter: { filter, assetTypes: [] }, params: { lastPostId, itemLimit } });
  }

  // ── Users ── (request shapes taken from Invo's own web app, app.invoapp.com main.dart.js)
  /** Invo's search box: partial match on username/name → { users: InvoUserSummary[] } */
  async searchUsers(query: string): Promise<InvoUserSummary[]> {
    const r: any = await this.post('/v1_0/search/users', { query });
    return Array.isArray(r?.users) ? r.users : [];
  }
  /** Exact lookup by username or id. Returns null when Invo answers 404 "User not found". */
  async getUser(by: { username: string } | { userId: string }): Promise<InvoUser | null> {
    const body = 'username' in by ? { userId: null, usersUsername: by.username } : { userId: by.userId, usersUsername: null };
    try {
      const r: any = await this.post('/v1_0/users/get_user', body);
      return r?.user ?? null;
    } catch (e) {
      if (e instanceof InvoApiError && e.status === 404) return null;
      throw e;
    }
  }
  /** The signed-in account (GET /users/get_user without parameters, as Invo's app does). */
  async getCurrentUser(): Promise<InvoUser | null> {
    const r: any = await this.get('/v1_0/users/get_user');
    return r?.user ?? null;
  }
  /** Users that `userId` follows, one page: { following: InvoUserSummary[] } */
  async getFollowing(userId: string, page = 1, size = 50): Promise<InvoUserSummary[]> {
    const r: any = await this.post('/v1_0/users/get_following', { userId, query: null, params: { page, size } });
    return Array.isArray(r?.following) ? r.following : [];
  }
  /** One user's portfolios with closed/won/lost/winRate (no percentChange/liquidated in this response). */
  async getUserPortfolios(userId: string, page = 1, size = 20): Promise<any[]> {
    const r: any = await this.post('/v1_0/portfolios/v2/get_users_portfolios', { userId, params: { isDeleted: false, page, size } });
    return Array.isArray(r?.portfolios) ? r.portfolios : [];
  }

  /**
   * The open trades in one portfolio, as Invo's app lists them when a portfolio is opened
   * (request shape from app.invoapp.com/main.dart.js; reply observed 2026-12-09). Unlike the feed,
   * this includes trades the trader never posted. Items have the feed's trade ("update") shape.
   */
  async getPortfolioInvestments(portfolioId: string, page = 1, size = 100): Promise<any[]> {
    const path = '/v1_0/investments/get_investments';
    const r: any = await this.post(path, { isOpen: true, params: { page, size }, portfolioId });
    if (!r || typeof r !== 'object' || r.success === false || !('investmentsTicker' in r)) {
      throw new InvoApiError(`Invo get_investments: unexpected reply${r?.error ? ` (${JSON.stringify(r.error).slice(0, 120)})` : ''}`, 200, path);
    }
    return Array.isArray(r.investmentsTicker) ? r.investmentsTicker : [];
  }

  /**
   * One page of the portfolios `userId` follows ("Watching" in Invo's app), most recently followed
   * first: { savedPortfolios: [{ portfolio, createdAt }] }, `createdAt` being when it was followed. The
   * next page is asked for with sinceTimestamp = the last item's createdAt in whole seconds, as Invo's
   * app pages it. Request shape from app.invoapp.com/main.dart.js; reply verified live 2026-12-10
   * (read-only call).
   */
  async getFollowedPortfolios(userId: string, sinceTimestamp = 0, size = 20): Promise<{ portfolio: any; createdAt: string | null }[]> {
    const path = '/v1_0/portfolios/get_users_followed_portfolios';
    const r: any = await this.post(path, { context: { filter: 'following' }, userId, params: { sinceTimestamp, size } });
    if (!r || typeof r !== 'object' || !Array.isArray(r.savedPortfolios)) {
      throw new InvoApiError(`Invo get_users_followed_portfolios: unexpected reply${r?.error ? ` (${JSON.stringify(r.error).slice(0, 120)})` : ''}`, 200, path);
    }
    return r.savedPortfolios
      .filter((x: any) => x && typeof x === 'object' && x.portfolio && typeof x.portfolio === 'object')
      .map((x: any) => ({ portfolio: x.portfolio, createdAt: typeof x.createdAt === 'string' ? x.createdAt : null }));
  }

  /**
   * One page of a LIVE portfolio's positions. Live portfolios mirror the trader's real exchange account;
   * their trades are not in get_investments. GET /dex/portfolio/position/{portfolioId}/list?isOpen=&limit=
   * (at most 100)&cursor=, served from the API root (no /v1_0), as Invo's web app asks for it. Reply
   * { success, data: { portfolioId, pnlUnit, isOpen, positions, nextCursor, sync } }, sync being one of
   * pending, syncing, ready, failed (verified live 2026-12-10, read-only; the open list came back whole
   * whatever the limit).
   */
  async getLivePositions(portfolioId: string, opts: { isOpen: boolean; cursor?: string | null; limit?: number }): Promise<{ positions: any[]; nextCursor: string | null; sync: string | null }> {
    const q = new URLSearchParams({ isOpen: opts.isOpen ? 'true' : 'false', limit: String(Math.min(100, Math.max(1, Math.trunc(opts.limit ?? 100)))) });
    if (opts.cursor) q.set('cursor', opts.cursor);
    const path = `/dex/portfolio/position/${pathId(portfolioId)}/list?${q}`;
    const r: any = await this.get(path);
    const d = r?.data;
    if (!r || r.success !== true || !d || typeof d !== 'object' || !Array.isArray(d.positions)) {
      throw new InvoApiError(`Invo live positions: unexpected reply${r?.error ? ` (${JSON.stringify(r.error).slice(0, 120)})` : ''}`, 200, path);
    }
    return {
      positions: d.positions.filter((p: any) => p && typeof p === 'object'),
      nextCursor: typeof d.nextCursor === 'string' && d.nextCursor ? d.nextCursor : null,
      sync: typeof d.sync === 'string' ? d.sync : null,
    };
  }

  /**
   * One live position, open or closed (closed ones carry exitPx, closedAt and closeReason):
   * GET /dex/portfolio/position/{portfolioId}/{positionId} → { success, data: { portfolioId, pnlUnit,
   * ownerUserId, position } } (from Invo's web app, verified live 2026-12-10, read-only). null when
   * Invo answers 404.
   */
  async getLivePosition(portfolioId: string, positionId: string): Promise<{ ownerUserId: string | null; position: any } | null> {
    const path = `/dex/portfolio/position/${pathId(portfolioId)}/${pathId(positionId)}`;
    let r: any;
    try { r = await this.get(path); } catch (e) {
      if (e instanceof InvoApiError && e.status === 404) return null;
      throw e;
    }
    const d = r?.data;
    if (!r || r.success !== true || !d || typeof d !== 'object' || !d.position || typeof d.position !== 'object') {
      throw new InvoApiError(`Invo live position: unexpected reply${r?.error ? ` (${JSON.stringify(r.error).slice(0, 120)})` : ''}`, 200, path);
    }
    return { ownerUserId: typeof d.ownerUserId === 'string' ? d.ownerUserId : null, position: d.position };
  }

  // ── Social ──
  followUser(userId: string) { return this.post('/v1_0/users/follow', { objectId: userId }); }
  unfollowUser(userId: string) { return this.post('/v1_0/users/unfollow', { objectId: userId }); }
  /** Follow / unfollow one portfolio (request shape from Invo's web app: { objectId: portfolioId }). */
  followPortfolio(portfolioId: string) { return this.post('/v1_0/portfolios/follow', { objectId: portfolioId }); }
  unfollowPortfolio(portfolioId: string) { return this.post('/v1_0/portfolios/unfollow', { objectId: portfolioId }); }

  // ── Trading ──
  getTradeUpdates(investments: { baseShortId: string; mimicStartedAt: string }[]) {
    return this.post('/dex/trade', { investments });
  }
  checkAccountReady() { return this.post('/dex/account/ready', {}); }
  // Position records, as Invo's own web app ("PerpsRecorder" in app.invoapp.com/main.dart.js) sends them.
  recordOpen(payload: RecordOpenPayload) { return this.post('/dex/position/create', payload); }
  /** A size change on our own position (Invo's app: recordEdit). */
  recordUpdate(payload: RecordUpdatePayload) { return this.post('/dex/position/update', payload); }
  /** A size change made to follow a specific update of the source trade (Invo's app: the Mimic button on an update). */
  mimicCopy(copy: MimicCopyRef, update: RecordUpdatePayload) { return this.post('/dex/mimic/copy', { copy, update }); }
  recordClose(payload: RecordClosePayload) { return this.post('/dex/position/close', payload); }
  getInvestmentStatus(investmentBaseId: string) { return this.get(`/investment/status/${encodeURIComponent(investmentBaseId)}`); }
}

/** HL order submission as Invo records it: the signed order action, its nonce and HL's reply. */
export interface InvoSubmission { hlOrder: unknown; nonceMs: number; hlResponse?: unknown }

export interface RecordOpenPayload {
  clientTxId: string;
  coin: string;
  assetIndex: number;
  entry: { side: 'long' | 'short'; marginMode: 'isolated' | 'cross'; leverage?: number; tpPx?: string; slPx?: string };
  submission: InvoSubmission;
  summary: { qtyBefore?: string; qtyAfter?: string; intendedLeverage?: number };
  mimicMeta: {
    portfolioId: string;
    creatorInvoUserId: string;
    initialSourcePaperUpdateId: string;
    sourcePaperTradeBaseId: string;
    sourcePaperTradeBaseShortId?: string;
  };
}

/** Body of /dex/position/update, and the `update` half of /dex/mimic/copy. */
export interface RecordUpdatePayload {
  clientTxId: string;
  /** Optional in Invo's app too: Invo finds the position by account + asset when absent. */
  baseShortId?: string;
  coin: string;
  assetIndex: number;
  submissions: (InvoSubmission & { kind: 'size_increase' | 'size_reduce' })[];
  summary: { qtyBefore: string; qtyAfter: string; intendedLeverage?: number };
}

/** The source update being mimicked: its investment (update) id and the source trade's baseShortId. */
export interface MimicCopyRef { investmentId: string; investmentBaseShortId: string; updateType: 'increase' | 'decrease' }

export interface RecordClosePayload {
  clientTxId: string;
  /** Optional in Invo's app too. */
  baseShortId?: string;
  assetIndex: number;
  submission: InvoSubmission;
  summary: { qtyBefore: string; qtyAfter: string };
}

/** First non-empty string value of `key` anywhere in an Invo response (shapes vary). */
export function findStringField(resp: unknown, key: string, depth = 0): string | null {
  if (!resp || typeof resp !== 'object' || depth > 5) return null;
  const o = resp as Record<string, unknown>;
  if (typeof o[key] === 'string' && o[key]) return o[key] as string;
  for (const v of Object.values(o)) {
    const r = findStringField(v, key, depth + 1);
    if (r) return r;
  }
  return null;
}

/** Invo's create reply carries positionRecordId/eventId; a baseShortId is used only if one appears. */
export function findBaseShortId(resp: unknown): string | null { return findStringField(resp, 'baseShortId'); }
