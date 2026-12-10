# Architecture

```
            ┌──────────────── Docker network "internal" (no internet, no published ports) ───────────────┐
 Browser ──▶│ Caddy :443 ──▶ static dashboard (Next.js export)                                          │
 (HTTPS)    │        └──────▶ api:4000  (Fastify) ──┐                                                   │
            │                                       │ commands table + NOTIFY      ┌──────────────┐     │
            │                                       ▼                              │  Postgres 16 │     │
            │                              worker (trading engine) ◀──────────────▶│  (all state) │     │
            │                                       │                              └──────────────┘     │
            └───────────────────────────────────────┼──── "egress" network ─────────────────────────────┘
                                                    ▼
                            Invo API · Hyperliquid API · Telegram
```

| Process | Responsibility |
|---|---|
| **worker** (`server/src/worker`) | The only process that trades. It polls Invo, processes signals, sends orders, reconciles, applies risk limits, runs discovery and sends notifications. One instance at a time. |
| **api** (`server/src/api`) | Auth, read views and settings. It **never trades**: every action is written to the `commands` table and the worker carries it out. Live updates reach the browser over a WebSocket fed by Postgres `NOTIFY`. |
| **web** (`web/`) | Static Next.js/React/Tailwind dashboard, mobile-first. |
| **Postgres** | The single source of truth: signals, decisions, orders, fills, positions, settings, encrypted credentials, audit log. Schema is in `server/migrations`. |

## Module map (`server/src`)

| Module | Role |
|---|---|
| `invo/client.ts` | Client for reverse-engineered Invo endpoints only (refresh token, feed, portfolios and their trades, user search and lookup, follow and unfollow of users and portfolios, `/dex/trade`, `/dex/position/create\|update\|close`, `/dex/mimic/copy`). Every request shape comes from the original code or from Invo's own web app. Refreshes the token proactively and once on a 401. |
| `invo/parse.ts` | Feed post → normalized signal. Coin normalization (`-PERP`, `k` prefixes). Builds the `source_event_key`. |
| `signals/monitor.ts` | Polls the feed. On first run it records a baseline (history is never replayed). Pages back to fill gaps. Inserts signals idempotently (`ON CONFLICT DO NOTHING`). |
| `signals/processor.ts` | The signal state machine. Classifies each event against the stored source position (open / increase / reduce / close), then sizes it, risk-checks it and executes it. |
| `signals/source-exits.ts` | Cross-checks open source positions through `/dex/trade`, to catch closes that never reached the feed. |
| `signals/portfolio-watch.ts` | Reads each followed portfolio's open trades: paper portfolios with `investments/get_investments`, live portfolios with Invo's live position list (`/dex/portfolio/position/{id}/list`). Trades the bot has no record of become signals with origin `portfolio` (the first read is a baseline), so unposted trades are copied; size changes become updates; a paper trade leaving the list triggers the exit check, and a live position leaving it is looked up for its close. Reads are paced under Invo's rate limits, longest unread first. |
| `signals/unposted.ts` | Alerts for unposted trades in portfolios you do not follow: a change in the portfolio summary triggers a read of the full trade list, and only trades opened since the previous check are reported. |
| `copy/sizing.ts`, `copy/leverage.ts` | Pure functions for the four sizing modes and the leverage policy. Each step is recorded for the UI. |
| `risk/engine.ts`, `risk/metrics.ts` | Pure pre-trade checks; daily loss, drawdown and exposure. |
| `execution/executor.ts` | Persists the order (cloid) → submits → confirms by cloid → records fills. Resolves ambiguous outcomes. Never retries blindly. |
| `positions/manager.ts` | Safe close/reduce: reads the real exchange size, caps to it, uses reduce-only, and never reverses. |
| `positions/reconcile.ts` | Startup and periodic reconciliation, in-flight order recovery, and "adopt exchange size". |
| `hyperliquid/signer.ts` | Self-contained L1 action signing (msgpack + keccak + EIP-712). Byte-identical to the official SDK (see the unit test). |
| `hyperliquid/client.ts` | Info queries and the live exchange adapter (orders, leverage, cloid lookup, fills, builder fee). |
| `exchange/paper.ts` | Paper exchange persisted in Postgres, priced from real mids. Enforces reduce-only and margin, and simulates Hyperliquid liquidations. Supports fault injection for tests. |
| `positions/paper-liquidation.ts` | Every 3 s in paper mode: liquidates positions whose price reached the liquidation price and closes their copies in the same transaction. |
| `traders/`, `discovery/` | Username search (Invo `search/users`), username → id resolution (`users/get_user`), per-trader stats (`portfolios/v2/get_users_portfolios`), follow, unfollow (three policies), blacklist, per-trader overrides; discovery scoring with fail-closed qualification. |
| `crypto/` | AES-256-GCM credential vault, scrypt passwords. |
| `notifications/telegram.ts` | Outbox-based Telegram delivery with per-event toggles. |

## Signal lifecycle

```
detected ──▶ processing ──▶ executed | partially_executed
                  │                ▲
                  ├──▶ rejected    │ (risk, stale, unverified, missing data, conflict…; reason stored)
                  ├──▶ ignored     │ (no change in source size, unfollowed trader)
                  ├──▶ failed      │ (exchange rejected / no fill)
                  └──▶ needs_review  (status unknown, or position mismatch → trading paused)
```

Every transition writes a row to `signal_events`. Each decision is stored in `copy_decisions`
with its reasons, deviations, sizing steps and risk checks, so the dashboard can explain *why*
something happened.

## Idempotency and exactly-once

1. **Source event key.** `post:<postId>` for active/update posts, or `close:<baseId>` for closes.
   It is unique in `signals`, so a replay or a duplicate poll cannot create a second signal.
2. **Order intent before submission.** The `orders` row with a fresh cloid is committed *before*
   the HTTP call. On a crash or timeout, the order is looked up by cloid (`orderStatus`) rather
   than resubmitted.
3. **Unknown means stop.** If the outcome still can't be determined, the order is set to
   `unknown`, the signal to `needs_review`, and the trading state to `paused_entries`.
4. **Database guards.** A unique partial index allows one active copy per source position and
   mode (`positions_one_per_source`), and another allows one in-flight reduce-only order per
   position (`orders_one_inflight_close`).
5. **Startup recovery** (`worker/main.ts`):
   1. Resolve in-flight orders by cloid.
   2. Requeue signals stuck in `processing`. This is safe because their orders were resolved in
      step 1.
   3. Reconcile with the exchange.
   4. Only then start the loops.

   Closed positions are never reopened, and missing positions are never recreated.

## Safe exit procedure

For every close or reduction:
1. Read the actual exchange position for the coin.
2. Target = min(requested, the app's attributable size, the exchange size in the same direction).
3. If the exchange holds nothing in the same direction, mark the copy as externally closed and
   send no order.
4. Place a reduce-only IOC order (with slippage), then confirm the fill by cloid.
5. Re-read the exchange position and verify it hasn't flipped side.

Hyperliquid enforces reduce-only on its side as well. The reduce-only flag is part of the signed
action (proved by the signer equivalence test).

## Reporting copies to Invo (live only)

Copies are reported to Invo the way Invo's own web app reports a Mimic. The app's "PerpsRecorder"
in `app.invoapp.com/main.dart.js` was read to get the exact requests:

| Change to the copy | Request | Notes |
|---|---|---|
| Opened | `POST /dex/position/create` | `entry`, `submission`, `summary`, `mimicMeta` (portfolio, creator, initial update, source `baseId` and `baseShortId`). Invo answers `{positionRecordId, eventId, cloids, oids}`. |
| Increased / partly reduced, following a trader update | `POST /dex/mimic/copy` | `copy: {investmentId: <trader's update id>, investmentBaseShortId: <trader's baseShortId>, updateType: increase\|decrease}` plus `update` (below). Links the change to the trader's update, like the Mimic button. |
| Increased / reduced otherwise, or the mimic request rejected (4xx) | `POST /dex/position/update` | `update`: `clientTxId`, `coin`, `assetIndex`, `submissions: [{kind: size_increase\|size_reduce, hlOrder, nonceMs, hlResponse}]`, `summary: {qtyBefore, qtyAfter, intendedLeverage}`. Same `clientTxId` as the rejected mimic request. |
| Closed | `POST /dex/position/close` | `submission`, `summary`. `baseShortId` is optional (Invo's app also omits it when unknown). |

`hlOrder` is the exact order action signed and sent to Hyperliquid (`{type:"order", orders, grouping,
builder}`), `nonceMs` its signing nonce, and `hlResponse` Hyperliquid's reply. Live orders store
these verbatim (`orders.hl_action`, `orders.hl_nonce`), so nothing is rebuilt after the fact.

Guarantees:
- Reports are sent only after the exchange order has settled. A failed report never changes or
  retries the trade.
- A timeout or 5xx is not resent another way, because Invo may already have stored it. Only an
  outright rejection (4xx) of `/dex/mimic/copy` falls back to `/dex/position/update`.
- Changes and closes are reported only for copies whose open Invo accepted.
- Nothing is sent in paper mode, or when `execution.invoRecordPositions` is off.
- Invo's builder fee follows the same switch: with reporting off, orders carry no `builder` field.
- Every request and Invo's answer is kept in `invo_reports` and shown on the position page.

## Paper liquidations

Paper mode liquidates the way Hyperliquid does for isolated margin. Every 3 seconds the worker
compares each paper position's mid price with its liquidation price: the price at which the
position's equity falls to the maintenance margin. Maintenance margin is half the initial margin at
the coin's maximum leverage (rate `1 / (2 × maxLeverage)`):

    long:  (entry − entry/leverage) / (1 − rate)      short: (entry + entry/leverage) / (1 + rate)

So a 40x BTC short (max 40x) is liquidated after a ~1.2% rise, and a 10x ETH long (max 25x) after a
~8.2% fall. `coinLeverageCapPct` (Settings → Trading) keeps copies below a share of the coin's maximum
so this distance stays close to what the leverage suggests; `liquidationRoomPct` in
`src/copy/leverage.ts` computes it with the same formula. A position past that price is closed at the mid with simulated slippage. It pays the
taker fee but no builder fee, and its loss is capped at the position's margin. The copies holding
it are closed (`close_reason = 'liquidated'`) in the same transaction, sharing the loss by size. A
`liquidation` row in `position_updates` puts the loss in daily P&L and the risk limits. A
`position_closed` alert says how much margin was lost.

Limits: prices are sampled every 3 s, so a wick shorter than that can be missed. Hyperliquid
liquidates on its mark price; paper uses the mid.

## Trading states

| State | New entries/increases | Exits & reductions | Set by |
|---|---|---|---|
| `running` | yes | yes | Start / Resume |
| `paused_entries` (initial) | **no** | yes | Pause, risk limits, API failures, unknown orders, mismatches, restore |
| `emergency_stop` | no | close_all: closed now; halt_only: **suspended** | Emergency stop |

## Data model (main tables)

- **Users and config:** `users`, `sessions`, `settings` (one JSON row per section, validated by
  zod), `authentication_credentials` (encrypted), `worker_state`.
- **Traders:** `traders`, `followed_traders` (with `copy_other_portfolios`), `followed_portfolios`
  (portfolios read directly, with their follow time and baseline), `blacklisted_traders`, `discovery_runs`.
- **Signals:** `source_positions` (the trader's position, keyed by Invo `baseId`), `signals`,
  `signal_events`, `copy_decisions`.
- **Copies:** `positions` (our copies, with all source identifiers: `portfolio_id`, `base_id`,
  `base_short_id`, initial update/post ids, plus Invo's `positionRecordId` for our copy), `position_updates`,
  `orders` (live orders keep the exact signed HL action and nonce: `hl_action`, `hl_nonce`), `fills`, `executions`,
  `invo_reports` (every report sent to Invo and Invo's answer).
- **Paper ledger:** `paper_account`, `paper_positions`, `paper_orders`, `paper_fills`,
  `paper_leverage`.
- **Monitoring:** `equity_snapshots`, `risk_events`, `system_events`, `notifications`,
  `audit_log`, `commands`.
