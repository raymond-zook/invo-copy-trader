#!/usr/bin/env bash
# First-time install on a fresh Ubuntu 22.04/24.04 server (e.g. Hetzner Cloud). Run as root:
#   curl -fsSL https://raw.githubusercontent.com/<you>/invo-copy-trader/main/deploy/scripts/install.sh | bash
# or, from a clone:  sudo ./deploy/scripts/install.sh
set -euo pipefail
REPO_URL="${REPO_URL:-https://github.com/AKCodez/invo-copy-trader.git}"
APP_DIR="${APP_DIR:-/opt/copytrader}"

[ "$(id -u)" = 0 ] || { echo "run as root (sudo)"; exit 1; }
echo "==> Installing Docker, git, firewall"
apt-get update -y
apt-get install -y ca-certificates curl git ufw openssl
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sh; fi

echo "==> Firewall: allow SSH, HTTP, HTTPS only"
ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
ufw --force enable

if [ ! -d "$APP_DIR/.git" ]; then
  if [ -f "$(dirname "$0")/../../docker-compose.yml" ]; then APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)"; else git clone "$REPO_URL" "$APP_DIR"; fi
fi
cd "$APP_DIR"

if [ ! -f .env ]; then
  echo "==> Creating .env"
  read -r -p "Domain name pointing to this server (leave empty to use the IP with a self-signed cert): " DOMAIN
  read -r -p "Dashboard username [admin]: " ADMIN_USER; ADMIN_USER="${ADMIN_USER:-admin}"
  while true; do read -r -s -p "Dashboard password (min 12 chars): " ADMIN_PW; echo; [ ${#ADMIN_PW} -ge 12 ] && break; echo "too short"; done
  cp .env.example .env
  sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" .env
  sed -i "s|^MASTER_KEY=.*|MASTER_KEY=$(openssl rand -hex 32)|" .env
  sed -i "s|^ADMIN_USERNAME=.*|ADMIN_USERNAME=${ADMIN_USER}|" .env
  grep -v '^ADMIN_PASSWORD=' .env > .env.tmp && printf 'ADMIN_PASSWORD=%s\n' "$ADMIN_PW" >> .env.tmp && mv .env.tmp .env
  if [ -n "$DOMAIN" ]; then
    sed -i "s|^SITE_ADDRESS=.*|SITE_ADDRESS=${DOMAIN}|; s|^PUBLIC_ORIGIN=.*|PUBLIC_ORIGIN=https://${DOMAIN}|" .env
  else
    IP="$(curl -fsS https://api.ipify.org || hostname -I | awk '{print $1}')"
    sed -i "s|^SITE_ADDRESS=.*|SITE_ADDRESS=https://${IP}|; s|^PUBLIC_ORIGIN=.*|PUBLIC_ORIGIN=https://${IP}|; s|^TLS_DIRECTIVE=.*|TLS_DIRECTIVE=tls internal|; s|^DEFAULT_SNI=.*|DEFAULT_SNI=${IP}|" .env
  fi
  chmod 600 .env
  echo "IMPORTANT: back up the MASTER_KEY line from $APP_DIR/.env somewhere safe. Without it stored credentials cannot be decrypted."
fi

echo "==> Building and starting (first build takes a few minutes)"
docker compose up -d --build
echo "==> Waiting for health"
for i in $(seq 1 60); do
  if docker compose exec -T api wget -qO- http://127.0.0.1:4000/api/health 2>/dev/null | grep -q '"ok":true'; then break; fi; sleep 5
done
docker compose ps
# remove the bootstrap password from .env once the user exists
sed -i 's|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=|' .env
echo
echo "Done. Open $(grep ^PUBLIC_ORIGIN .env | cut -d= -f2) and sign in."
echo "Trading starts in PAPER mode and is NOT started until you press Start trading."
