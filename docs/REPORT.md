# Implementation report

Branch `autonomous-platform`. Date: 2026-12-09.

## Summary

The original repository was a CLI driven by a Claude Code skill: AI ran at runtime, state lived
in memory, and closes were unsafe. It has been replaced by a deterministic, self-hosted platform:
- a TypeScript worker (the trading engine)
- a Fastify API
- a Next.js mobile-first dashboard
- PostgreSQL
- Docker Compose with Caddy HTTPS, plus install, backup, restore and update scripts

The Invo endpoints the original code used are preserved and no new ones were invented. The
original audit is in [AUDIT.md](AUDIT.md).

## Features completed

- **Signal ingestion.** Feed polling with a first-run baseline (history is never replayed),
  pagination backfill, and idempotent storage keyed by the source event. Exits are cross-checked
  through `/dex/trade`.
- **Copy actions.** Open, increase, partial reduce and close are classified against the stored
  source position. Long and short are both supported, and so are leverage copy, fixed leverage
  and caps.
- **Sizing.** Four modes: `fixed_usd`, `pct_account`, `multiplier`, `proportional`. Missing
  inputs lead to a rejection with the reason stored. A per-trader override is available.
- **Execution.**
  - The cloid is persisted before submission.
  - Results are confirmed by cloid.
  - Partial fills are handled.
  - Only the *confirmed* unfilled remainder is retried, and never blindly.
  - An unknown outcome sets the order to `unknown`, the signal to `needs_review`, and pauses
    entries.
- **Safe closes.** Reduce-only orders, capped to the actual exchange size, verified afterwards so
  they can never reverse a position. Hyperliquid enforces reduce-only on its side too.
- **Hyperliquid signer.** Self-contained, and byte-identical to the SDK in tests. This removes
  the SDK's hidden `setReferrer` call.
- **Builder fee.** The fee is attached correctly as 35 tenths of a basis point (0.035%). The
  original README claimed 0.35%. The live preflight checks `maxBuilderFee`. The fee is tied to the
  "report copies to Invo" setting: when reporting is off, orders carry no builder fee.
- **Invo recording.** Copies are reported to Invo the way Invo's own web app reports a Mimic:
  - opens via `/dex/position/create`, with the real `mimicMeta`;
  - increases and reductions via `/dex/mimic/copy`, linked to the trader's update, falling back to
    `/dex/position/update`;
  - closes via `/dex/position/close`.

  Each report carries the exact signed Hyperliquid order, its nonce and Hyperliquid's reply. Every
  report and Invo's answer is logged in `invo_reports`. A report is skipped (and logged) when an
  identifier is missing; nothing is fabricated.
- **Reconciliation.** Runs at startup and periodically.
  - In-flight orders are recovered by cloid.
  - Interrupted signals are requeued.
  - A mismatch blocks entries until it is adopted or fixed.
  - External closes are detected.
  - Positions are never reopened.
- **Risk controls.** Daily loss, drawdown, total/asset/trader exposure, maximum open positions,
  signal age, free margin, a pause after N consecutive API failures, emergency stop (close_all or
  halt_only), and three trading states.
- **Traders.**
  - Search Invo users by username (Invo's own search) and follow from the results; follow by username or ID.
  - "Import from Invo": list everyone the connected Invo account follows and follow them in bulk; already-followed
    traders are reported as such (no duplicate follow), blacklisted ones are skipped, and one failure never stops the rest.
  - Three unfollow policies (the default is manage_until_close).
  - Blacklist.
  - Discovery that keeps the original criteria and is fail-closed.
  - Auto-follow is optional and respects the blacklist and deliberate unfollows.
- **Paper exchange.** Real mids, fees, slippage, a margin check and reduce-only enforcement,
  persisted in Postgres.
- **Dashboard.** Mobile-first, with these pages:
  - Overview: controls and health.
  - Traders and trader detail: overrides, stats, copies.
  - Positions: the source and the copy side by side, the exchange position, close, review,
    adopt.
  - History: executions, all signals with a status filter, orders.
  - Signal detail: decision, sizing steps, risk checks, timeline, raw payload.
  - Settings: every section; connections; account; logs.
  - Realtime updates over WebSocket.
- **Settings.** Persisted in Postgres and validated on the frontend and backend. Every change is
  audited.
- **Security.** Encrypted credentials, scrypt, secure sessions, CSRF protection, rate limiting,
  log redaction, no secrets in responses, Postgres not exposed, non-root containers, security
  headers.
- **Notifications.** Telegram, through an outbox, with a toggle per event.
- **Deployment.** Docker Compose, Caddy auto-HTTPS, health checks, restart policies, nightly
  backups with retention, and install/update/backup/restore scripts. There is a beginner guide
  for Hetzner.
- **CLI.** `create-user`, `preflight`, `verify`, `status`, `pause`, `simulate`.

## Not completed / not verifiable here

| Item | Status |
|---|---|
| Real Invo API calls | **Not executed.** I had no Invo credentials. The client is built on the original code's endpoints and headers, and tested against a faithful fake. The request and response shapes of the position reports (`/dex/position/create\|update\|close`, `/dex/mimic/copy`) were later taken from Invo's web app code, but Invo accepting them is **not confirmed until the first live trade** (check the position page's "Reported to Invo" card). The `/dex/trade` shape is not confirmed; see AUDIT.md. |
| Live order round trip on Hyperliquid testnet | Test written; **skipped** because no testnet agent key was available. The public testnet info API tests **did** run against the real network and pass. |
| Mainnet live trading | Not exercised, by design. |
| Proportional sizing | Implemented, but Invo exposes no source equity, so in practice it **rejects** every trade. Use `fixed_usd` or `pct_account`. |
| Multi-user / 2FA | Single admin user only. |
| Telegram delivery to a real bot | The outbox, per-event toggles, retries and secret scrubbing are tested against a mocked Telegram API (`integration/notifications`); no real bot was used. |
| Nightly backup timing | The loop script is in place, but it was not observed firing at 03:00. Manual backup and restore were tested on the Docker stack. |

## Tests

Executed on 2026-12-09: `npx vitest run` in `server/`, against a local Postgres 16.

```
Test Files  13 passed (13)
     Tests  148 passed | 1 skipped (149)
```

- **Skipped (1):** the Hyperliquid testnet order round trip. It needs `HL_TESTNET_AGENT_KEY` and
  `HL_TESTNET_WALLET`.
- **Failed: none.**
- All 10 acceptance tests pass; the mapping is in [TESTING.md](TESTING.md).
- `tsc --noEmit` is clean for the server. `next build` (with its type check) is clean for the web
  app.

Other verification performed:
- `docker compose up --build` from a fresh `.env` came up healthy: db, api, worker and caddy.
  - Through Caddy: the dashboard and its deep links return 200, and `/api/health` reports ok.
  - Login works, and the security headers are present.
  - The API port (4000) is not reachable from the host, and the Compose Postgres has no
    published port.
- `backup-now.sh` and then `restore.sh` on the Docker stack: restored, came back healthy, and
  trading was left **paused**.
- `npm run cli simulate` against **live Hyperliquid mainnet prices** (paper). Scenario: 3
  traders, opens, an increase, a partial reduce, a close, plus a stale signal, an
  opposite-direction conflict, a leverage cap, and an unfollowed trader. Result: 6 executed, 4
  rejected for the right reasons, and reconciliation OK.
- Dashboard: Playwright screenshots on mobile (390px) and desktop (1366px), with no console
  errors.

## API dependencies

- **Invo (unofficial, reverse-engineered):**
  - `GET /v1_0/auth/refresh_token`, `posts/get_feed`, `get_portfolios_pl`, follow and unfollow,
    `/dex/trade`, `/dex/position/create`, `/dex/position/close`.
  - Added later for username search and import: `/v1_0/search/users`, `/v1_0/users/get_user` (also as
    GET for the signed-in account), `/v1_0/users/get_following`, `/v1_0/portfolios/v2/get_users_portfolios`. These were not invented: their request shapes come
    from Invo's own web app (`app.invoapp.com/main.dart.js`), and each was verified against the live
    API with a real account (read-only calls).
  - Added for following portfolios: `/v1_0/investments/get_investments` (a portfolio's trades; request
    shape from Invo's web app, verified live with a read-only call) and `/v1_0/portfolios/follow`,
    `/v1_0/portfolios/unfollow` (`{objectId}`, the same shape as following a user; taken from Invo's
    web app, not called during development).
  - Added for importing watched portfolios and reading live portfolios (request shapes from Invo's web
    app; each verified live with read-only calls on 2026-12-10):
    `/v1_0/portfolios/get_users_followed_portfolios` (`{context:{filter:'following'}, userId,
    params:{sinceTimestamp, size}}`, paged by the last item's `createdAt` in seconds), and, served from the
    API root without `/v1_0`, `GET /dex/portfolio/position/{portfolioId}/list?isOpen=&limit=(≤100)&cursor=`
    and `GET /dex/portfolio/position/{portfolioId}/{positionId}` (replies wrapped as `{success, data}`).
    Invo's RateLimit headers showed 100 requests per minute for `/dex/*` and 500 per 5 minutes shared by
    `get_investments` and `get_users_portfolios`; portfolio reads are paced under these.
  - Headers `x-app-version: 0.0.75` and `x-platform: web`.
  - Invo may change any of these without notice.
- **Hyperliquid:** `POST /info` (meta, allMids, clearinghouseState, orderStatus, userFillsByTime,
  maxBuilderFee) and `POST /exchange` (order, updateLeverage, cancelByCloid).
- **Telegram Bot API:** `sendMessage`.

## Security concerns

See [SECURITY.md](SECURITY.md). The main ones:
- The Invo token and the agent key are extracted from the browser.
- A root compromise of the server exposes `MASTER_KEY`.
- There is no 2FA.
- The Invo feed is a trust dependency, so a compromised trader account can emit signals. Limits
  cap the impact.

## Known limitations

- Hyperliquid nets positions per asset per account. Two followed traders in **opposite**
  directions on the same coin can't both be copied, so the later one is rejected. Copies in the
  same direction share one exchange position and are attributed internally.
- Leverage is per asset: a second copy on the same coin uses the existing leverage (logged as a
  deviation) or is rejected, depending on the policy.
- Daily loss = realized since 00:00 UTC + current unrealized. Deposits and withdrawals move
  equity, so reset the drawdown peak after a withdrawal.
- Signal latency is bounded by the feed poll interval (5 seconds by default) plus Invo's own
  posting delay.
- Exits that Invo never posts are caught by the `/dex/trade` check every 60 seconds by default.

## Before going live

1. Run in **paper** for at least a week with your real followed traders. Review History and
   Signals for unexpected rejections or deviations.
2. Confirm the Invo response shapes: check System → Events for `invo_record` errors after the
   first live copy, or test `recordOpen` with a tiny position.
3. Rehearse on **testnet**:
   - set `HL_NETWORK=testnet`
   - run the testnet order round-trip test
   - run a paper → live cycle on testnet
4. Run the **live preflight**: every check must be green, including the builder fee approval.
5. Set conservative limits: small `fixedUsd`, `maxDailyLossUsd`, `maxTotalExposureUsd`,
   `maxLeverage` ≤ 5, and `coinLeverageCapPct` (e.g. 50) so copies of coins with a low maximum
   leverage are not liquidated much earlier than their leverage suggests.
6. Turn on Telegram and test every alert you care about.
7. Back up `MASTER_KEY` off-server and confirm that backups are being copied off-server.
8. Practise an **emergency stop** in paper mode.
9. Switch to live with a small balance in the Hyperliquid account. An agent key can't withdraw,
   but it can trade everything in the account.
