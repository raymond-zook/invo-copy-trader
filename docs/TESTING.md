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
| unit/sizing | 14 | All 4 sizing modes, caps, rejection on missing data, proportional increase/reduce |
| unit/leverage-risk | 18 | Leverage policies, every risk rule |
| unit/qualify-parse | 18 | Feed parsing, coin normalization, discovery qualification (fail-closed), scoring |
| unit/secrets-settings | 8 | Encryption round trip and binding to the credential kind, password hashing, settings validation, log scrubbing |
| simulation/lifecycle | 19 | Open → increase → reduce → close, paper ledger, sizing per trader, trader names in alerts, builder fee only while reporting to Invo, acceptance tests 1–4, 7 and 10 |
| simulation/liquidation | 5 | Paper liquidation price against Hyperliquid's formula (and a real HL position), liquidation only once the price is reached, loss capped at the margin, shared between copies of one coin, the trader's later close ignored |
| simulation/failures | 27 | Restarts, crashes mid-order, ambiguous responses, partial fills, API outages, token expiry, reconciliation, unfollow policies, emergency stop: acceptance tests 5, 6, 8 and 9 |
| integration/api | 13 | Auth, CSRF, validation, commands, secret masking, views built from exchange state |
| integration/persistence | 14 | Migrations, unique guards, restart persistence, trader stats, follow by username, search, import from Invo |
| integration/live-adapter | 17 | Live adapter against a **signature-verifying fake Hyperliquid**: signer recovery, reduce-only, wrong key, network drop after apply, builder-fee preflight; live pipeline end to end; reports to Invo (exact signed order, mimic of increases/reductions, 4xx fallback, no resend on 5xx, setting off removes reports and the builder fee, preflight) |
| integration/notifications | 3 | Telegram outbox: suppression, per-event toggles, retry then give up, token never stored in errors |
| integration/hl-testnet | 6 | **Real Hyperliquid testnet** info API: meta, mids and tick validity, account state, cloid lookup, maxBuilderFee. The order round trip is **skipped** unless `HL_TESTNET_AGENT_KEY` and `HL_TESTNET_WALLET` are set. |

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
