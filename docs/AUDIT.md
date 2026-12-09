# Phase 1 — Repository Audit

Audited commit: `eca9d3b` (main). Every file in the repository was read. The README
was **not** taken at face value; each claim below was checked against source.

## 1. Inventory

| File | Lines | What it actually does |
|---|---|---|
| `src/env.ts` | 22 | Loads `.env`; exits if creds missing. Error text hard-codes a Windows path. |
| `src/invo-client.ts` | 188 | `fetch` wrapper for `api.invoapp.com`; JWT refresh via `GET /v1_0/auth/refresh_token`; 401 retry; base64-JSON fallback decoding. 11 endpoint wrappers. Module-global token state. |
| `src/hl-client.ts` | 100 | Wraps the `hyperliquid` npm SDK (v1.7.7) for leverage + IOC orders; raw `fetch` for `meta`, `allMids`, `clearinghouseState`. Builder `{0x557e…, fee: 35}` on every order. |
| `src/commands/preflight.ts` | 166 | Readiness checks (env, token expiry, SDK connect, `/dex/account/ready`, balance, market data). |
| `src/commands/verify.ts` | 109 | Calls 8 endpoints, prints results. |
| `src/commands/discover.ts` | 106 | Scans `get_portfolios_pl` (trending/all), the trending feed (5 pages), enriches feed users, filters with hard-coded thresholds, ranks by a composite score. |
| `src/commands/follow.ts` | 33 | follow/unfollow by Invo user ID. |
| `src/commands/monitor.ts` | 172 | Polls `posts/get_feed` (`following`) every 5 s, prints JSON lines for new verified trade posts; optional `/dex/trade` polling. In-memory dedupe only. |
| `src/commands/trade.ts` | 112 | Sets leverage, IOC order, records `/dex/position/create`. |
| `src/commands/close.ts` | 68 | Reads HL position, sends opposite IOC order, records `/dex/position/close`. |
| `.claude/commands/invo-copy-trade.md` | 729 | The Claude Code “skill”: **this is the runtime brain** — Claude reads monitor output and decides whether/how much to trade. |

There is no database, no persistence, no tests, no Dockerfile, no web UI.

## 2. Claude runtime dependencies

The CLI commands are plain Node, but **all orchestration is done by Claude**:
signal evaluation, sizing (“Single trader, strong streak → 75 % of allowed size”),
remembering `baseShortId`s, deciding to close, re-launching the monitor in
`--wait-for-signal` mode. Without Claude nothing trades and nothing closes.
→ Replaced by a deterministic worker. No AI is used at runtime.

## 3. Defects and safety issues found in the existing code

| # | Severity | Finding | Evidence |
|---|---|---|---|
| D1 | **Critical** | Close orders are sent with `reduce_only: false`. A stale position read, a double close, or a race with a source re-entry can **open a reversed position**. | `hl-client.ts placeMarketOrder` always `reduce_only:false`; `closePosition` reuses it. |
| D2 | **Critical** | The README's justification ("reduce_only:true breaks phantom-agent signing") is not supported by the SDK source: the SDK serialises `r: a.reduce_only` identically for `true`/`false` in key order `a,b,p,s,r,t` (same as the official Python SDK). The new signer is tested to produce byte-identical hashes to the SDK and the recovered signer is asserted, with `r:true`. See `server/test/unit/hl-signer.test.ts`. | SDK `dist/index.mjs`, function building the order wire. |
| D3 | **High** | The `hyperliquid` SDK silently sends a `setReferrer` action (the SDK author's referral code) on first asset lookup, signed with the user's agent key. Undisclosed side-effect on the user's account. | SDK `getAssetIndex` → `setTimeout(() => this.setReferrer())`. |
| D4 | **High** | `trade.ts` generates a random `baseShortId` locally that is **never sent to Invo**. The README tells users to close with it — Invo cannot know this ID. | `trade.ts genBaseShortId()`; not in `RecordOpenPayload`. |
| D5 | **High** | `mimicMeta` is filled with **random UUIDs** by default, so Invo never links the copy to the source trader. The skill doc even says "random is fine". | `trade.ts` lines building `mimicMeta`. |
| D6 | High | Monitor dedupe is in memory; first poll is discarded. Any restart loses or replays signals. Signals arriving while the process is down are lost forever (including **exits**). | `monitor.ts seenPosts`, `isFirstFeedPoll`. |
| D7 | High | Monitor ignores the `portfolioIds` it is given — every verified post from any followed user is emitted. | `monitor.ts` never filters on `portfolioIds`. |
| D8 | Medium | `action` classification bug: anything that is not a close and where `changes.isAdded !== false` is "open" — increases and reductions are misclassified; reductions are never detected. | `monitor.ts` action logic. |
| D9 | Medium | Price rounding uses `toPrecision(5)` only. Hyperliquid also requires ≤ `6 − szDecimals` decimals for perps; low-priced assets are rejected. | `hl-client.ts`. |
| D10 | Medium | Order result is never inspected: `status: 'filled'` is printed even if HL returned `{error: …}` or a resting order. | `trade.ts` final `console.log`. |
| D11 | Medium | Builder fee documented as "0.35 %". HL builder `f` is in **tenths of a basis point**: `35` = 3.5 bp = **0.035 %**. Nothing checks the user has approved the builder (`maxBuilderFee`); unapproved → every order rejected. | README vs HL API semantics. |
| D12 | Low | `get()` ignores HTTP status codes, returns parsed body even on 5xx. Access token logged nowhere, but preflight prints first 6 chars of the agent key. | `invo-client.ts get`; `preflight.ts`. |
| D13 | Low | `closePosition` sizes from a separate `getPositions` call than the one `close.ts` reports as `qtyBefore` — two reads, race window. | `close.ts` + `hl-client.ts`. |
| D14 | Info | Static asset table in README (max leverage etc.) is already stale on testnet; metadata must be fetched at runtime. | live `meta` query. |

## 4. What is preserved

* Invo HTTP client: base URL, headers (`x-app-version`, `x-platform`), refresh flow,
  401-retry, base64-JSON fallback, every endpoint path and body shape — ported into
  `server/src/invo/client.ts` with only defensive additions (timeouts, status
  checks, secret redaction, typed errors, token-expiry surfacing). **No endpoint was invented.**
* Feed signal field mapping (`update.ticker/directionLong/leverage/entryPrice/
  closingPrice/isOpen/verifiedTrade/portfolio.id/owner.id/baseId/baseShortId`).
* Discovery algorithm (sources, enrichment, filters, composite score) — now
  parameterised by settings and unit-tested.
* `/dex/position/create` and `/dex/position/close` payload shapes, now populated
  with the **real** source identifiers.
* Hyperliquid info endpoints and order wire format; builder-fee integration
  (now configurable and verified against `maxBuilderFee` before trading).

## 5. Missing functionality (vs. requirements)

Everything listed in the spec beyond the CLI: persistence, autonomous worker,
idempotent event pipeline, sizing modes, risk engine, reconciliation, paper
trading, dashboard, auth, notifications, Docker deployment, tests, docs.

## 6. Unverifiable without user credentials

No Invo account or Hyperliquid key was available during this work. The following
were therefore implemented defensively from the existing code + the shapes it
documents, and are flagged in the final report:

* Exact response shape of `/dex/position/create`. *Update:* Invo's web app parses
  it as `{positionRecordId, eventId, cloids, oids}`; there is no `baseShortId`. The
  app now stores `positionRecordId` and sends update/close reports without a
  `baseShortId`, exactly as Invo's app does (see ARCHITECTURE.md, "Reporting copies
  to Invo"). Earlier builds skipped the close report when no `baseShortId` came back.
* Exact shape of `/dex/trade` responses (used for source-exit reconciliation).
* Whether feed posts carry source position **size** in a usable unit
  (`update.entrySize`). Modes that need it refuse to trade when it is absent.

## 7. Implementation plan

Phases 2–7 as specified. Architecture in `docs/ARCHITECTURE.md`.
