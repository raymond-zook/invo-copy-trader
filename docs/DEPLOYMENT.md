# Deploying on Hetzner (beginner guide)

You end up with your own server running the dashboard at `https://your-domain`, trading 24/7 in
paper mode until you decide otherwise. It takes about 30 minutes and costs about €5/month.

## 1. Create the server

1. Sign up at **console.hetzner.cloud** and create a project.
2. **Add Server**:
   - **Location:** any. Falkenstein, Nuremberg or Helsinki are fine.
   - **Image:** Ubuntu 24.04.
   - **Type:** Shared vCPU, **CX22** (2 vCPU / 4 GB). The smallest ARM CAX11 also works.
   - **SSH key:** on your PC, run `ssh-keygen -t ed25519` (press Enter for every prompt), then
     paste the contents of `~/.ssh/id_ed25519.pub`. SSH keys are much safer than passwords.
   - Optionally tick **Backups**.
3. Create it and note the **IPv4 address**.

## 2. (Recommended) point a domain at it

At your domain registrar, add an **A record**, for example `trade.example.com` → your server's
IPv4. Wait a few minutes. With a domain you get a real HTTPS certificate automatically.

Without a domain, the installer uses `https://<ip>` with a self-signed certificate, and your
browser shows a warning that you have to accept.

## 3. Install

From your PC:

```bash
ssh root@YOUR_SERVER_IP
apt-get update && apt-get install -y git
git clone https://github.com/<your-account>/invo-copy-trader.git /opt/copytrader
cd /opt/copytrader
./deploy/scripts/install.sh
```

The installer:
- installs Docker
- turns on the firewall, allowing only SSH, 80 and 443
- asks for your domain, a dashboard username and a password (12+ characters)
- generates the database password and `MASTER_KEY`
- builds everything and starts it

The first build takes 3–5 minutes.

**Now save the `MASTER_KEY` line** from `/opt/copytrader/.env` in your password manager:

```bash
grep MASTER_KEY /opt/copytrader/.env
```

## 4. First login

1. Open `https://trade.example.com` (or `https://<ip>`) and sign in.
2. **Settings → Connections:** paste your Invo refresh token and wallet address. For live trading
   later you also need the Hyperliquid agent key (see CREDENTIALS.md). Each one is verified when
   you save it.
3. **Settings → Notifications:** set up Telegram (optional, but recommended).
4. **Settings → Risk / Trading:** review the limits. The defaults are conservative.
5. **Traders:** search for a trader by Invo username, press **Import from Invo** to follow traders your Invo
   account already follows, or run discovery.
6. **Overview → Start trading.** You are in **PAPER** mode: real prices, simulated fills.

## 5. Going live (only when ready)

Read [REPORT.md § Before going live](REPORT.md#before-going-live) first. Then:

1. Optionally rehearse on testnet: set `HL_NETWORK=testnet` in `.env`, then run
   `docker compose up -d`.
2. Settings → Trading → **Run live preflight**. Every check must be green.
3. **Switch to LIVE…** and type `LIVE`.
4. Start with small sizes (`fixedUsd` around $15–25 and a low `maxDailyLossUsd`).

## Everyday commands (on the server, in /opt/copytrader)

| What | Command |
|---|---|
| Status | `docker compose ps` |
| Worker logs | `docker compose logs -f --tail 100 worker` |
| Update | `./deploy/scripts/update.sh` |
| Backup now | `./deploy/scripts/backup-now.sh` |
| Restore | `./deploy/scripts/restore.sh backups/<file>.dump` |
| Pause from the shell | `docker compose exec worker node dist/cli/index.js pause` |
| Stop everything | `docker compose down` (data is kept in Docker volumes) |
| New admin password | `docker compose exec api node dist/cli/index.js create-user admin` |

## Security checklist

- [ ] SSH key login only: set `PasswordAuthentication no` in `/etc/ssh/sshd_config`, then run
      `systemctl restart ssh`.
- [ ] `ufw status` shows only 22, 80 and 443.
- [ ] `ADMIN_PASSWORD` is empty in `.env` (the installer clears it).
- [ ] `MASTER_KEY` is stored somewhere other than the server.
- [ ] Backups are copied off the server.
- [ ] Optionally add a Hetzner Cloud Firewall that restricts port 22 to your IP.
