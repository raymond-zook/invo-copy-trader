# Security

## Threat model (summary)

| Asset | Protection |
|---|---|
| Hyperliquid agent key (can trade, **cannot withdraw**) | AES-256-GCM in Postgres (`MASTER_KEY` comes from the environment, never from the DB). Additional authenticated data binds each ciphertext to its credential kind. The key is never returned by the API and never logged. |
| Invo refresh token | Same protection. Only the expiry and a fingerprint are shown. |
| Dashboard | Single-user login. scrypt password hash. Login rate limit (5/min). 256-bit session tokens, stored only as SHA-256. Cookies are `httpOnly`, `SameSite=Strict`, and `Secure` over HTTPS. A CSRF header (`x-requested-with: copytrader`) is required on every mutating request. Changing the password ends all sessions. |
| Database | Never published. The `internal` Docker network has no route to the internet. Only Caddy (80/443) is exposed, and the firewall allows 22/80/443 only. |
| Funds | Paper by default. Live mode needs credentials, a green preflight and a typed confirmation, and deployment never enables it. Risk limits, a pause on anomalies, and reduce-only exits. |

## Controls

- **No secrets in logs.** pino redaction plus `scrubSecrets()` for error messages. Hex keys,
  JWTs and bearer tokens are masked. There are tests for this.
- **No secrets in API responses.** `/api/credentials` returns status, fingerprint, expiry and
  the public wallet address only.
- **HTTP headers** (Caddy plus the API): HSTS, a CSP with `frame-ancestors 'none'`,
  `X-Frame-Options DENY`, `nosniff`, and `Referrer-Policy same-origin`.
- **Trader photos**: the dashboard's CSP allows images from its own origin only, so traders' Invo profile
  photos are fetched by the API (`/api/traders/:id/avatar`, login required) and cached in memory. It fetches
  only https URLs on Invo's image hosts (CloudFront `d112q0mhwynmtz.cloudfront.net`, the `involio-images`
  bucket), follows no redirects, caps each photo at 3 MB and serves only PNG, JPEG, GIF or WebP (checked by
  their first bytes, so no SVG). The browser never contacts Invo's CDN.
- **Input validation.** Every API body is parsed with zod. Settings are validated twice (UI and
  API), plus cross-field rules: live requires `liveConfirmed`, and min ≤ max.
- **Privilege separation.** The API cannot trade; it can only enqueue commands for the worker.
  Containers run as non-root (`node`).
- **Audit log** of every settings change, credential change (the value is never stored in the
  log), control action and manual position action, together with the actor.
- **Dangerous actions need a confirmation:** emergency stop, manual close, mark closed, adopt,
  paper reset, going live. The API also requires `confirm: true`.

## Findings in the original code (fixed; see AUDIT.md)

- **The hyperliquid SDK silently called `setReferrer`** on first use, a signed action that the
  user never requested. The SDK is no longer used for signing. A self-contained signer is
  verified byte-for-byte against the SDK in the tests.
- **Closes were sent with `reduce_only: false`**, based on a false claim that reduce-only breaks
  signing. A close could therefore *open* or reverse a position. All exits are now reduce-only
  and capped to the actual exchange size.
- **Fabricated Invo identifiers** (random `mimicMeta`, a fake `baseShortId`). Real identifiers are
  now used, or the Invo recording step is skipped and logged.

## Your responsibilities

- Keep `MASTER_KEY` secret and backed up separately from the database backups.
- Use an **agent** key, never your main wallet key. Revoke agents you no longer use on
  Hyperliquid.
- Keep the server patched: `apt-get upgrade`, then `./deploy/scripts/update.sh`.
- Use SSH keys and turn off password SSH.

## Known residual risks

- The Invo API is reverse-engineered: it can change, and a compromised Invo account could
  publish false trades. Mitigations: the verified-trade requirement, the signal age limit, and
  the exposure/leverage caps.
- An attacker with root on the server can read `MASTER_KEY` from the environment and decrypt the
  credentials. Encryption at rest protects database dumps and backups, not a compromised host.
- The dashboard has a single user and no 2FA. Put it behind a VPN or Cloudflare Access if you
  need more.
- `script-src 'unsafe-inline'` is required by the Next.js static export's inline bootstrap
  scripts.
