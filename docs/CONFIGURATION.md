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
| `INVO_API_BASE` / `INVO_APP_VERSION` | api.invoapp.com / 0.0.96 | The bot identifies itself to Invo as this app version (`x-app-version`), as Invo's web app does. Once a day the worker asks Invo (`/app_requires_upgrade`, the check Invo's app makes at start) whether it must upgrade, and alerts on Telegram (as an API-failure alert) and in System health when the answer becomes "recommended" or "required". Bump it to the version Invo's current web app sends, then restart. |
| `INVO_APP_RELEASE` / `INVO_APP_BUILD_NUMBER` | 1.1.10 / 94 | Sent as `x-app-release` / `x-app-build-number`, like Invo's web app (the values in app.invoapp.com/version.json). Left out when empty. |
| `WORKER_STALE_SEC` | 60 | Heartbeat age at which the dashboard shows the worker as down. |
| `BACKUP_RETENTION_DAYS` / `BACKUP_HOUR_UTC` | 14 / 3 | Nightly `pg_dump`. |

## Trading settings

| Setting | Default | Meaning |
|---|---|---|
| `mode` | paper | `live` requires `liveConfirmed=true`, set only through the typed confirmation dialog. |
| `sizingMode` | tiered | `tiered`: a percentage of the whole balance or of what is left, as notional, chosen by open copies and the trader's win rate (below). `fixed_usd`: notional of `fixedUsd`. `pct_account`: `pctAccount`% of equity as notional. `multiplier`: source size × `multiplier` (needs the source size). `proportional`: the same fraction of equity as the trader (needs source equity, **which Invo does not expose, so these trades are rejected**). |
| `fixedUsd` / `pctAccount` / `multiplier` / `proportionalPct` | 25 / 5 / 1 / 100 | Parameters for each mode. |
| `tierOpenPositions` / `tierWinRatePct` | 4 / 85 | Tiered mode: the open-copy count from which the "busy" percentages apply, and the win-rate threshold (%). |
| `tierHighPct` / `tierLowPct` | 20 / 10 | Tiered mode, fewer than `tierOpenPositions` copies open: % (of `tierBase`) for a trader whose win rate is at or above `tierWinRatePct` / below it. |
| `tierBusyPct` / `tierBusyLowPct` | 25 / 10 | Tiered mode, `tierOpenPositions` or more copies open: the same two cases (of `tierBusyBase`). |
| `tierBase` / `tierBusyBase` | account_value / free_cash | What each row's percentages are taken of: `account_value` = the whole balance (account value), `free_cash` = what is left (account value minus the value of the open positions). |
| `maxPositionUsd` + `sizeOverCapPolicy` | 250, reject | Above the cap: reject, or cap (logged as a deviation). |
| `maxOpenPositions` | 10 | |
| `leverageMode` / `fixedLeverage` | copy / 3 | Copy the trader's leverage, or use a fixed one. |
| `maxLeverage` + `leverageOverCapPolicy` | 10, reject | Above the cap: reject, or use the max (logged). Leverage is also clamped to the asset's maximum. |
| `leverageMismatchPolicy` | use_existing | Hyperliquid has one leverage per asset. If a position already exists: use its leverage (logged), or reject. |
| `coinLeverageCapPct` + `coinLeverageCapPolicy` | off, lower | Copies use at most this % of the coin's maximum leverage on Hyperliquid (rounded down, at least 1x). A copy at a coin's maximum is liquidated after about half the move its leverage suggests: maintenance margin is half the initial margin at the maximum, so a 3x short on UMA (3x max) is liquidated after a ~14% rise. At 50%, UMA is copied at 1x (liquidation ~71% away) and a 10x-max coin at 5x; BTC (40x max) is not limited below 20x. Policy `lower` keeps the position size and uses more margin; `skip` doesn't copy the trade. The copy decision and the "Copied" alert record the change and both liquidation distances. Applies to new positions; an open position on the coin keeps its leverage. |
| `marginMode` | isolated | |
| `allowedAssets` / `blockedAssets` | [] / [] | |
| `copyIncreases` / `copyReductions` | true / true | When off, increases are skipped. With reductions off, a partial reduction is rejected (logged), but a **full close is always mirrored**. |
| `paperInitialBalance` | 1000 | |

Tiered sizing (Settings → Trading, "Tiered sizing" card): for each new copy, notional = the row's base
× the tier percentage. By default, while fewer than 4 copies are open the base is the whole balance
(account value), and from 4 open it is what is left: the account value minus the value (notional) of
the open positions on the exchange, read when the trade arrives. With $1,000 and traders at 85% or
more that gives $200, $200, $200, $200, then 25% of what is left: $50, $37.50, and so on. "Open copies" are counted as for `maxOpenPositions` (including copies whose
order is in flight). The win rate is the trader's Invo win rate shown on their page (refreshed with the
trader's stats); a trader with no closed trades has no win rate and gets the lower column. Every
choice is recorded in the trade's sizing steps. `maxPositionUsd`, the minimum trade size and the risk
limits apply as for any mode; increases and reductions keep following the trader's size changes. A
per-trader sizing override replaces the global mode for that trader.

Per-trader overrides (trader page): sizing mode and amount, max position, leverage cap, max total
exposure to the trader (wins over `maxExposurePerTraderUsd` and the win-rate limit), max open copies of
the trader (applies even when `maxOpenCopiesPerTrader` is off), allowed assets, and copy increases/reductions.

Portfolios (trader page): each of a followed trader's Invo portfolios has a **Follow** button.
- **Following a portfolio** makes the worker read its open trades straight from Invo every
  `portfolioWatchIntervalSec` (`investments/get_investments`, one request per followed portfolio).
  New trades in it are copied even when the trader never posts them to the feed, with their real
  direction, entry, leverage and size; size changes are copied as increases or reductions. Trades
  already open when you follow are recorded and never copied (the same rule as following a trader).
  When a copied trade leaves the open list, the `/dex/trade` exit check runs at once and the copy
  is closed at Invo's reported price. A trade that is both posted and in a followed portfolio is
  copied once.
- **Live portfolios** (marked "Live") mirror the trader's real exchange account. Invo lists none of their
  trades in `get_investments`, so the worker reads Invo's live position list instead
  (`GET /dex/portfolio/position/{id}/list?isOpen=true`): each position's coin, side, leverage, entry
  and size in coins. Opens, increases and reductions are copied as for paper portfolios, and live
  positions count as verified trades. When a copied position leaves the list, Invo's record of it
  (`GET /dex/portfolio/position/{id}/{positionId}`) gives the close and its exit price. No close is
  inferred while Invo reports the list as still syncing. A position Invo no longer has at all is
  reported once (`live_position_missing`, plus an `api_failure` alert) and its copy is left open for you.
- **Pacing:** Invo rate-limits each IP per group of endpoints (seen in its RateLimit headers):
  `get_investments` shares 500 requests per 5 minutes with `get_users_portfolios`, which the
  unposted-trade check also uses, and `/dex/*` allows 100 per minute, shared with the `/dex/trade` exit
  check. So each watch round reads at most 60 paper and 80 live portfolios per minute of
  `portfolioWatchIntervalSec` (5 and 6 at 5 s), the ones read longest ago first. With more followed
  portfolios than that, each is read every few rounds instead of every round. A 429 answer stops reads
  of that kind for the rest of the round.
- Following in the bot also follows the portfolio on Invo (`portfolios/follow`), best effort: a
  failure is shown on the trader page and does not stop the bot from reading the portfolio.
  Unfollowing does the reverse; copies already open keep following their exits. Unfollowing the
  trader unfollows their portfolios.
- **"Also copy trades this trader posts from portfolios you don't follow"** (on by default): when on,
  posted trades from any portfolio are copied, as before. When off, only followed portfolios are
  copied. Only new opens are filtered; copies already open are always followed to the close. Posts
  from deleted portfolios carry no portfolio, so the bot asks `/dex/trade` (which returns the trade's
  `portfolioId`) and skips the trade if it is not in a followed portfolio or cannot be placed.

Unposted-trade alerts: Invo sometimes notifies followers of a trade without publishing a feed post.
For portfolios you do not follow (when other portfolios are copied), every
`unpostedTradeCheckIntervalSec` the worker reads each followed trader's portfolio list
(`get_users_portfolios`). That list names at most three open assets, so a change in it is only a
hint: the portfolio's full trade list is then read, and only trades **opened since the previous
check** are considered. One `unposted_trade` notification is sent per trade that the bot still has
no record of after 90 s, with its direction, leverage and entry. The first check is a baseline. An
old trade that merely becomes visible in the three-asset summary is not reported.

## Risk settings

| Setting | Default | Meaning |
|---|---|---|
| `maxDailyLossUsd` | 100 | Realized (net of fees) since 00:00 UTC + current unrealized. Hitting it pauses entries. |
| `maxDrawdownPct` | 25 | From peak equity. Pauses entries. Use "Reset drawdown peak" after a withdrawal. |
| `maxTotalExposureUsd` / `maxExposurePerAssetUsd` / `maxExposurePerTraderUsd` | 2000 / 500 / 500 | Notional, checked before every entry/increase. |
| `traderLimitPolicy` | cap | An entry or increase that would take the trader past their limit (`maxExposurePerTraderUsd`, or the trader's own "max total exposure" override): `cap` shrinks it so the trader's total equals the limit (rounded down to the lot, logged as a deviation; rejected when less than the minimum trade is left), `reject` rejects it. |
| `traderLimitByWinRate` | false | **On:** each trader's dollar limit is `traderLimitHighUsd` when their Invo win rate is at or above `traderLimitWinRatePct`, else `traderLimitLowUsd` (traders with no closed trades get the low one), instead of `maxExposurePerTraderUsd`. A trader's own limit (trader page) still wins. Shrinking or rejecting follows `traderLimitPolicy`; a rejection names the limit and the win rate. |
| `traderLimitWinRatePct` / `traderLimitHighUsd` / `traderLimitLowUsd` | 85 / 500 / 250 | The threshold and the two limits for `traderLimitByWinRate`. |
| `maxOpenCopiesPerTrader` | empty (off) | At most this many copies of one trader open at once; a new position from a trader at the limit is rejected (adds and closes are not affected). A trader's own number (trader page, "max open copies") applies even when this is empty. |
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
| `unpostedTradeCheckIntervalSec` | 60 | One Invo request per followed trader per check, plus one per portfolio whose summary changed |
| `portfolioWatchIntervalSec` | 15 | How often followed portfolios' open trades are read (one Invo request per portfolio, at most 60 paper and 80 live portfolios per minute: see Pacing) |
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
- The Invo stats of followed traders (win rate, closed trades, return…) are refreshed once a day, a few
  traders per run (a failed refresh is retried an hour later). Tiered sizing and the per-trader win-rate
  limit use these numbers. "Refresh stats" on a trader's page refreshes one at once.

### Invo follows

- `autoImportInvoFollows` (default **off**): every `invoImportIntervalMinutes` (default 10) the worker reads
  who your Invo account follows and follows each of them here (shown as "from Invo"), so their new trades
  are copied. No new Invo follow is made (you already follow them there). Never imported: blacklisted
  traders, and traders you unfollowed here while their Invo follow stayed. A trader the bot had unfollowed
  on Invo whom you then follow again on Invo is imported again. At most 25 per run; the rest follow on the
  next run. The "Import from Invo" button still lets you pick traders by hand.
- `autoImportInvoPortfolios` (default **off**): every `invoImportIntervalMinutes` the worker reads the
  portfolios your Invo account watches ("Watching" in Invo, `portfolios/get_users_followed_portfolios`)
  and follows each of them here, live portfolios included. Trades already open in a portfolio when it is
  imported are not copied; its new trades are. An owner not followed here yet is followed too, with only
  their followed portfolios copied ("Also copy trades this trader posts from portfolios you don't follow"
  off) and no Invo follow made. No Invo call follows anything: you already watch these portfolios. Never
  imported: portfolios of blacklisted traders, portfolios and traders you unfollowed here while the Invo
  follow stayed, and portfolio types other than paper and live (listed in the result). A portfolio the bot
  had unfollowed on Invo that you watch again is imported again. At most 25 per run. One alert lists what
  was imported. The trader import runs first, so traders you follow on Invo are followed whole.
- `neverUnfollowOnInvo` (default **off**): off, unfollowing a trader here also unfollows them on Invo once
  their copies have closed (and unfollowing a portfolio unfollows it on Invo). On, Invo follows are left in
  place; those are marked "kept" and are never removed later, even if you switch the option off again.

## Display

How the dashboard shows times (Settings → Display), saved with the other settings so it applies on every
device you sign in from (each browser also keeps a copy, so pages open in the right zone at once):

| Setting | Default | Options |
|---|---|---|
| `timeZone` | `local` (each browser's own zone) | `America/New_York`: US Eastern time, EST/EDT; the header shows **ET** |
| `clock` | `auto` (the browser's usual clock) | `12h` (with AM/PM), `24h` |

Display only: the bot itself keeps working in UTC (the daily loss limit, the daily summary hour, Telegram
messages, logs). Where the dashboard describes those, it adds the time in Eastern time, e.g. "realised since
7:00 PM ET (00:00 UTC)".

## Notifications

Telegram, with a toggle for each event. The bot token and chat id show as **valid** in Settings → Connections
once a message (or the test message) is delivered with them. If Telegram rejects one of them (a wrong or revoked bot
token; a wrong chat id, or the bot was blocked or removed), that one shows as **invalid** with Telegram's reason.
Temporary failures (rate limits, timeouts) leave the status unchanged.

- trader followed
- source signal (off by default; noisy)
- trade copied, trade rejected
- execution failed
- position closed, with the copy's return: its net result after all fees on the margin it put up
  (entry value of everything bought ÷ leverage), and how far the price moved in its favour or against it
- copy near its liquidation price: when the price comes within `liquidationWarningPct` (default 3%) of the
  liquidation price, and again, louder, within a third of that (1%). Hyperliquid holds one position per
  coin, so the check is per coin and names every trader whose copy is in it. It alerts again only after
  the price has been well clear (more than 1.5× the distance). High-leverage copies can open already
  inside the distance (a 40x BTC copy is about 1.25% from liquidation): they alert once when opened.
- daily summary (`dailySummaryHourUtc`, default 20)
- loss threshold
- API failure
- auth expired
- worker crash
- emergency stop
- reconcile mismatch
