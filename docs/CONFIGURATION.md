# Configuration

There are two layers of configuration:
- **Environment** (`.env`): infrastructure, secrets bootstrap, network. Restart to apply.
- **Settings** (dashboard → Settings): trading behaviour. Stored in Postgres and validated on
  both the frontend and the backend (`server/src/settings/schema.ts`). Changes take effect within
  seconds, and every change is written to the audit log.

## Environment variables

| Variable | Default | Notes |
|---|---|---|
| `POSTGRES_PASSWORD` | — (required) | Internal only. |
| `MASTER_KEY` | — (required) | 64 hex chars (32 bytes). Encrypts credentials. **Back it up.** |
| `SITE_ADDRESS` | `:80` | A domain (gets automatic HTTPS), or `https://<ip>` together with `TLS_DIRECTIVE=tls internal`. |
| `PUBLIC_ORIGIN` | `http://localhost` | The exact URL users open. Used for the origin check. |
| `TLS_DIRECTIVE` | empty | `tls internal` for a self-signed certificate on an IP address. |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | admin / — | Creates the first user if none exists. Clear the password afterwards. |
| `SESSION_TTL_HOURS` | 168 | Dashboard session lifetime. |
| `HL_NETWORK` | `mainnet` | Network for **live** trading (`testnet` for rehearsal). Paper always uses mainnet prices. |
| `HL_BUILDER_ADDRESS` | Invo builder | Builder fee recipient attached to orders. |
| `HL_BUILDER_FEE_TENTHS_BPS` | 35 | 35 = 0.035%. Unit is tenths of a basis point. Attached only while `execution.invoRecordPositions` is on; `0` disables it entirely. The preflight checks your approved max (only when reporting is on). |
| `INVO_REFRESH_TOKEN`, `HL_AGENT_KEY`, `WALLET_ADDRESS`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | empty | Optional bootstrap. They are copied **encrypted** into the DB on start, and it is better to enter them in the dashboard instead. |
| `LOG_LEVEL` | info | Secrets are redacted from logs. |
| `INVO_API_BASE` / `INVO_APP_VERSION` | api.invoapp.com / 0.0.75 | Invo rejects unknown app versions. Bump this if Invo updates. |
| `WORKER_STALE_SEC` | 60 | Heartbeat age at which the dashboard shows the worker as down. |
| `BACKUP_RETENTION_DAYS` / `BACKUP_HOUR_UTC` | 14 / 3 | Nightly `pg_dump`. |

## Trading settings

| Setting | Default | Meaning |
|---|---|---|
| `mode` | paper | `live` requires `liveConfirmed=true`, set only through the typed confirmation dialog. |
| `sizingMode` | fixed_usd | `fixed_usd`: notional of `fixedUsd`. `pct_account`: `pctAccount`% of equity as notional. `multiplier`: source size × `multiplier` (needs the source size). `proportional`: the same fraction of equity as the trader (needs source equity, **which Invo does not expose, so these trades are rejected**). |
| `fixedUsd` / `pctAccount` / `multiplier` / `proportionalPct` | 25 / 5 / 1 / 100 | Parameters for each mode. |
| `maxPositionUsd` + `sizeOverCapPolicy` | 250, reject | Above the cap: reject, or cap (logged as a deviation). |
| `maxOpenPositions` | 10 | |
| `leverageMode` / `fixedLeverage` | copy / 3 | Copy the trader's leverage, or use a fixed one. |
| `maxLeverage` + `leverageOverCapPolicy` | 10, reject | Above the cap: reject, or use the max (logged). Leverage is also clamped to the asset's maximum. |
| `leverageMismatchPolicy` | use_existing | Hyperliquid has one leverage per asset. If a position already exists: use its leverage (logged), or reject. |
| `marginMode` | isolated | |
| `allowedAssets` / `blockedAssets` | [] / [] | |
| `copyIncreases` / `copyReductions` | true / true | When off, increases are skipped. With reductions off, a partial reduction is rejected (logged), but a **full close is always mirrored**. |
| `paperInitialBalance` | 1000 | |

Per-trader overrides (trader page): sizing mode and amount, max position, leverage cap, allowed
assets, and copy increases/reductions.

Portfolios to copy (trader page): all of a trader's Invo portfolios (default) or only the ones
ticked. Only new opens are filtered; copies already open are always followed to the close. Posts
from deleted portfolios carry no portfolio, so the bot asks `/dex/trade` (which returns the trade's
`portfolioId`) and skips the trade if it is not in a ticked portfolio or cannot be placed.

Unposted-trade alerts: Invo sometimes notifies followers of a trade without publishing a feed post,
so it cannot be copied (the portfolio list names the asset only). Every
`unpostedTradeCheckIntervalSec` the worker compares each followed trader's open-trade assets per
copied portfolio (`get_users_portfolios`) with the trades the feed delivered, and sends one
`unposted_trade` notification per asset that stays unexplained for 90 s. The first check is a
baseline; a second unposted trade in an asset already open is not detected.

## Risk settings

| Setting | Default | Meaning |
|---|---|---|
| `maxDailyLossUsd` | 100 | Realized (net of fees) since 00:00 UTC + current unrealized. Hitting it pauses entries. |
| `maxDrawdownPct` | 25 | From peak equity. Pauses entries. Use "Reset drawdown peak" after a withdrawal. |
| `maxTotalExposureUsd` / `maxExposurePerAssetUsd` / `maxExposurePerTraderUsd` | 2000 / 500 / 500 | Notional, checked before every entry/increase. |
| `maxSignalAgeSec` | 120 | Older entries are rejected. **Exits are honoured whatever their age.** |
| `minFreeMarginUsd` | 0 | |
| `apiFailurePauseThreshold` | 5 | Consecutive Invo/HL failures before entries pause. |
| `emergencyBehavior` | close_all | See OPERATIONS.md. |

## Execution settings

| Setting | Default | Meaning |
|---|---|---|
| `orderType` | market_ioc | IOC at mid ± slippage, or a limit at the source entry ± slippage. |
| `maxSlippagePct` | 1 | |
| `executionTimeoutSec` | 20 | How long to confirm an order by cloid before it becomes `unknown`. |
| `maxRetries` / `retryDelayMs` | 2 / 1500 | Only for the *confirmed* unfilled remainder of an IOC order. |
| `minTradeUsd` | 11 | Hyperliquid's minimum is $10 of notional. |
| `feedPollIntervalSec` / `syncIntervalSec` / `sourceExitCheckIntervalSec` | 5 / 30 / 60 | |
| `unpostedTradeCheckIntervalSec` | 60 | One Invo request per followed trader per check |
| `reconcileTolerancePct` | 2 | |
| `invoRecordPositions` | true | Live only. **On:** copies are reported to Invo (open, increase, reduce, close) the way Invo's Mimic does, so they show in your Invo portfolio, and every order carries Invo's builder fee (`HL_BUILDER_*`). **Off:** nothing is reported and orders carry **no** builder fee (paper mode charges it the same way). Read for each execution, so a change applies from the next order. Telegram alerts and automatic closes work either way. |

## Discovery settings

These are the original repository's criteria, kept as defaults:

| Setting | Default |
|---|---|
| `minClosedPositions` | 100 |
| `minDaysActive` | 90 |
| `minWinRate` | 75% |
| `minPercentReturn` | 500% |
| `minWinLossRatio` | 3 |
| `excludeLiquidated` | true |

Other discovery behaviour:
- `autoDiscover` and `autoFollow` are **off** by default.
- Qualification is fail-closed: a criterion that can't be evaluated because Invo has no data for
  it counts as failed.
- Auto-follow never follows blacklisted traders or traders you deliberately unfollowed.

## Notifications

Telegram, with a toggle for each event:
- trader followed
- source signal (off by default; noisy)
- trade copied, trade rejected
- execution failed
- position closed
- daily summary (`dailySummaryHourUtc`, default 20)
- loss threshold
- API failure
- auth expired
- worker crash
- emergency stop
- reconcile mismatch
