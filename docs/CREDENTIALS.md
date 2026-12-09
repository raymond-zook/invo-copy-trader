# Credentials

All credentials are entered under **Settings → Connections** (or bootstrapped once from `.env`).
They are encrypted with AES-256-GCM using `MASTER_KEY` and are never shown again: the dashboard
displays only a fingerprint, the expiry date and the validation status. Saving a credential makes
the worker reload and verify it immediately.

| Credential | Lifetime | Used for |
|---|---|---|
| Invo refresh token | ~350 days | Reading the feed, following/unfollowing, `/dex/trade`, recording copies |
| Hyperliquid agent key | ~90 days | Signing orders (**live mode only**) |
| Hyperliquid wallet address | permanent | Your master account (positions, balance) |
| Telegram bot token + chat ID | permanent | Notifications (optional) |

You are alerted before a credential expires and when it does. Once the Invo token expires,
signal ingestion stops (and is shown as unhealthy). Positions are **not** abandoned: exits that
are already known still run against Hyperliquid.

## Invo refresh token

Invo has no official API. The token is extracted from the web app (this is the method documented
by the original project):

1. Open `app.invoapp.com` in Chrome and sign in.
2. Press F12 and go to **Application → Local Storage → `app.invoapp.com`**.
3. `FlutterSecureStorage.REFRESH_TOKEN` is AES-GCM encrypted. The base64 key is in the
   `FlutterSecureStorage` entry. Decrypt it and you get a JWT (it starts with `eyJ`).
4. Paste the JWT into Connections. The expiry is read from the token.

## Hyperliquid agent key and wallet

Two options:
- **Reuse Invo's agent.** In F12 go to **Application → IndexedDB → `invo_hl_agents` → `agents`
  → `current`** and copy `privateKey`. Invo authorizes this key for your account.
- **Create your own API wallet.** On app.hyperliquid.xyz go to **More → API → Generate**, then
  authorize it. Approve Invo's builder fee in the Invo app, or turn off **Settings → Execution →
  Report copies to Invo** (orders then carry no Invo fee), or set `HL_BUILDER_FEE_TENTHS_BPS=0`.

An agent key can trade but **cannot withdraw**. Never paste your main wallet's private key.

The wallet address is your *master* account address, not the agent's address.

**Live preflight** (Settings → Trading) checks:
- the network is reachable
- the account is readable
- the agent key is valid
- the builder fee approval is at least the configured fee (skipped when reporting to Invo is off: no fee is attached)

## Testnet rehearsal

Set `HL_NETWORK=testnet`, get testnet USDC from the faucet on app.hyperliquid-testnet.xyz, and
authorize an API wallet there.

## Telegram

1. Talk to @BotFather, send `/newbot`, and copy the token.
2. Send any message to your bot, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and
   copy `chat.id`.
3. Enter both under Connections, turn on Telegram in Settings → Notifications, and press
   **Send test**.
