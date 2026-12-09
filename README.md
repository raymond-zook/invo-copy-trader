# Invo Copy Trader — autonomous copy-trading platform

Copies trades from selected traders on [Invo](https://invoapp.com) onto your own
[Hyperliquid](https://hyperliquid.xyz) account, 24/7, with a mobile-first dashboard.

- **Deterministic runtime.** No AI or LLM is involved while it runs. Every decision is plain code
  and is written to an audit trail.
- **Faithful copying.** It mirrors opens, increases, partial reductions and closes, using the
  trader's leverage or your own. Missing source data is never guessed: the trade is rejected and
  the reason is logged.
- **Safe by construction.**
  - Every source event gets one durable, idempotent record.
  - Order IDs (cloids) are persisted *before* an order is submitted.
  - If an order's status is unknown, trading stops until it is resolved. Such an order is
    never retried blindly.
  - Exits are reduce-only, sized from the exchange's real position, and can never flip a
    position to the other side.
- **Paper mode by default.** Simulated fills at real Hyperliquid prices, including Hyperliquid-style
  liquidations of high-leverage positions. Live trading needs
  credentials, a preflight check and an explicit typed confirmation. Deployment never turns it on.
- **Self-hosted.** Docker Compose runs Postgres, the API, the worker, Caddy (automatic HTTPS) and
  nightly backups. Only ports 80 and 443 are exposed.

| Overview (mobile) | Positions (mobile) |
|---|---|
| ![](docs/screenshots/mobile-overview.png) | ![](docs/screenshots/mobile-positions.png) |

![History](docs/screenshots/desktop-history.png)

## Quick start (server)

```bash
git clone <this repo> /opt/copytrader && cd /opt/copytrader
sudo ./deploy/scripts/install.sh      # installs Docker + firewall, writes .env, starts everything
```

Then open the URL it prints:
1. Sign in.
2. Add credentials under **Settings → Connections**.
3. Follow traders.
4. Press **Start trading**. This runs in **paper** mode until you switch to live yourself.

The complete beginner walkthrough for a Hetzner server is in **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**.

## Local development

```bash
# Postgres 16 running locally, with a database and user called copytrader
cd server && npm install
export DATABASE_URL=postgresql://copytrader:pass@localhost:5432/copytrader MASTER_KEY=$(openssl rand -hex 32) \
       ADMIN_USERNAME=admin ADMIN_PASSWORD=change-me-please
npm run dev:api        # :4000 (runs migrations)
npm run dev:worker     # trading engine
npm run cli simulate   # optional: scripted paper scenario through the full pipeline (empty DB only)
cd ../web && npm install && npm run dev   # http://localhost:3000, proxies /api to :4000
```

Tests (they need a local Postgres; see [docs/TESTING.md](docs/TESTING.md)): `cd server && npm test`

## Documentation

| Doc | Contents |
|---|---|
| [docs/REPORT.md](docs/REPORT.md) | **Implementation report**: what is done and what isn't, test results, limitations, what to do before going live |
| [docs/AUDIT.md](docs/AUDIT.md) | Audit of the original repository (14 defects, including unsafe closes and a false signing claim) |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data flow, signal state machine, idempotency, reconciliation |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Every setting and environment variable, with defaults |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Day-to-day running, emergency stop, recovery runbooks, troubleshooting |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Step-by-step Hetzner deployment for beginners |
| [docs/BACKUP.md](docs/BACKUP.md) | Backup, restore and disaster recovery |
| [docs/CREDENTIALS.md](docs/CREDENTIALS.md) | How to get the Invo refresh token, Hyperliquid agent key and Telegram bot |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model, secret handling, hardening |
| [docs/TESTING.md](docs/TESTING.md) | Test suites, the 10 acceptance tests, the testnet procedure |

## Risk warning

Copy trading with leverage can lose your entire balance. Past performance of a trader doesn't
predict future results. Risk limits reduce exposure but can't prevent losses or liquidations.
Invo's API is unofficial and reverse-engineered, so it can change without notice. Run in paper
mode, then on Hyperliquid testnet, then with a small live balance. Read
[docs/REPORT.md § Before going live](docs/REPORT.md#before-going-live).
