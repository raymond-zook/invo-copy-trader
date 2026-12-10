# Testing

```bash
# A local Postgres with a user/database that the tests may DROP and recreate:
sudo -u postgres psql -c "CREATE USER copytrader WITH PASSWORD 'devpass' CREATEDB;" -c "CREATE DATABASE copytrader_test OWNER copytrader;"
cd server && npm install
npm test                 # everything
npm run test:unit        # pure logic
npm run test:simulation  # full pipeline in paper mode with fault injection
npm run test:integration # API, persistence, live adapter (fake HL), Hyperliquid testnet (real network)
```

`TEST_DATABASE_URL` overrides the default
`postgresql://copytrader:devpass@localhost:5432/copytrader_test`.

**No test uses real funds.**

## Suites

| File | Tests | What it covers |
|---|---|---|
| unit/hl-signer | 6 | msgpack, action hash and EIP-712 signature are **byte-identical to the official SDK**, including `reduce_only: true`, builder and cloid |
| unit/precision | 5 | Size flooring, 5 significant figures and decimal limits on prices, slippage |
| unit/sizing | 26 | All sizing modes (tiered included), caps, rejection on missing data, proportional increase/reduce |
| unit/leverage-risk | 30 | Leverage policies (including the coin leverage share, the liquidation distance and the copy alert note), every risk rule |
| unit/qualify-parse | 18 | Feed parsing, coin normalization, discovery qualification (fail-closed), scoring |
| unit/secrets-settings | 11 | Encryption round trip and binding to the credential kind, password hashing, settings validation, log scrubbing |
| unit/trader-limits | 5 | Per-trader limits: open-copy cap and dollar limit by win rate |
| unit/returns | 6 | What a closed copy returned; distance to liquidation |
| unit/value-estimate | 3 | Open position value estimate |
| unit/avatars | 6 | Trader profile photos |
| simulation/lifecycle | 19 | Open → increase → reduce → close, paper ledger, sizing per trader, trader names in alerts, builder fee only while reporting to Invo, acceptance tests 1–4, 7 and 10 |
| simulation/liquidation | 5 | Paper liquidation price against Hyperliquid's formula (and a real HL position), liquidation only once the price is reached, loss capped at the margin, shared between copies of one coin, the trader's later close ignored |
| simulation/liquidation-watch | 3 | Liquidation warnings |
| simulation/coin-leverage | 6 | Coin leverage share through the signal pipeline: off by default, lowered (same size, liquidation further away, survives a drop that liquidates the 10x copy, said in the copy alert), skipped with a reason, high-max coins untouched |
| simulation/failures | 29 | Restarts, crashes mid-order, ambiguous responses, partial fills, API outages, token expiry, reconciliation, unfollow policies, emergency stop: acceptance tests 5, 6, 8 and 9 |
| simulation/tiered-sizing | 9 | Tiered sizing through the signal pipeline |
| simulation/trader-limits | 6 | Per-trader open-copy limit and dollar limit by win rate |
| simulation/trader-comparison | 3 | Trader vs your copies: per trade their move, yours, the fees and your return; wins turned into losses by costs |
| simulation/portfolios | 20 | Following a trader's portfolios (unposted trades copied, baseline, size changes, exits, Invo follow), which portfolios are copied, alerts for unposted trades |
| simulation/watched-portfolios | 13 | Import of the portfolios you watch on Invo (owners followed for those portfolios only, no Invo follow calls, skips, paging, 25 per run); **live portfolios** read from Invo's live position list (baseline, opens, increases and reductions, closes at the exit price, no close inferred from a syncing list, a lost position reported once, legacy rows looked up); pacing of reads under Invo's rate limits, 429 handling |
| simulation/invo-import | 7 | Auto-import of the traders you follow on Invo; never unfollow on Invo |
| simulation/stats-refresh | 3 | Daily refresh of followed traders' Invo stats |
| simulation/trader-profiles | 2 | Trader profile photos from posts and lookups |
| simulation/app-version | 7 | Invo app version check (forced and recommended upgrades) |
| integration/api | 18 | Auth, CSRF, validation, commands, secret masking, views built from exchange state |
| integration/persistence | 14 | Migrations, unique guards, restart persistence, trader stats, follow by username, search, import from Invo |
| integration/live-adapter | 17 | Live adapter against a **signature-verifying fake Hyperliquid**: signer recovery, reduce-only, wrong key, network drop after apply, builder-fee preflight; live pipeline end to end; reports to Invo (exact signed order, mimic of increases/reductions, 4xx fallback, no resend on 5xx, setting off removes reports and the builder fee, preflight) |
| integration/notifications | 4 | Telegram outbox: suppression, per-event toggles, retry then give up, token never stored in errors |
| integration/hl-testnet | 6 | **Real Hyperliquid testnet** info API: meta, mids and tick validity, account state, cloid lookup, maxBuilderFee. The order round trip is **skipped** unless `HL_TESTNET_AGENT_KEY` and `HL_TESTNET_WALLET` are set. |

Last full run (2026-12-10): 307 tests in 29 files: 306 passed, 0 failed, 1 skipped (the testnet order round trip, which needs testnet credentials).

## The 10 acceptance tests

| # | Requirement | Test |
|---|---|---|
| 1 | One source event → at most one copied action | lifecycle: ACCEPTANCE 1 (duplicate polls, replayed posts) |
| 2 | Increases/reductions mirrored | lifecycle: ACCEPTANCE 2 |
| 3 | A source exit closes the correct copy only | lifecycle: ACCEPTANCE 3 |
| 4 | A close can never reverse a position | lifecycle: ACCEPTANCE 4, live-adapter reduce-only |
| 5 | Restart doesn't duplicate trades | failures: ACCEPTANCE 5 |
| 6 | Unfollow never abandons positions | failures: ACCEPTANCE 6 (4 tests) |
| 7 | Stale/invalid signals rejected | lifecycle: ACCEPTANCE 7 |
| 8 | API failures handled safely (no blind retry) | failures: ACCEPTANCE 8 plus the outage tests |
| 9 | Dashboard reflects the exchange | failures: ACCEPTANCE 9, api: ACCEPTANCE 9 |
| 10 | Everything auditable | lifecycle: ACCEPTANCE 10 |

## Testnet order round trip (manual, before going live)

```bash
HL_TESTNET_AGENT_KEY=0x... HL_TESTNET_WALLET=0x... npx vitest run test/integration/hl-testnet.test.ts
```

This opens a minimum-size ETH position on **testnet**, closes it reduce-only, and verifies that
the account is flat.

## Paper scenario against live prices

`npm run cli simulate` (empty database only) runs a scripted multi-trader scenario through the
real pipeline, priced from Hyperliquid mainnet mids.
