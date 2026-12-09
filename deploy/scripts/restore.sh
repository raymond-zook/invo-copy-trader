#!/usr/bin/env bash
# Restore a backup: ./deploy/scripts/restore.sh backups/copytrader-XXXX.dump
# Stops the worker and API first so nothing trades against a half-restored database.
set -euo pipefail
cd "$(dirname "$0")/../.."
f="${1:?usage: restore.sh <backup.dump>}"
[ -f "$f" ] || { echo "no such file: $f"; exit 1; }
read -r -p "This REPLACES the current database with $f. Type RESTORE to continue: " ok
[ "$ok" = "RESTORE" ] || { echo "aborted"; exit 1; }
docker compose stop worker api
docker compose exec -T db psql -U copytrader -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='copytrader' AND pid<>pg_backend_pid();" >/dev/null
docker compose exec -T db dropdb -U copytrader copytrader
docker compose exec -T db createdb -U copytrader copytrader
docker compose exec -T db pg_restore -U copytrader -d copytrader --no-owner < "$f"
# Safety: never resume trading automatically after a restore.
docker compose exec -T db psql -U copytrader -d copytrader -c \
  "INSERT INTO worker_state(key,value) VALUES ('trading_state', '{\"state\":\"paused_entries\",\"reason\":\"restored from backup — review positions, then Start trading\",\"changedAt\":\"$(date -u +%FT%TZ)\",\"changedBy\":\"restore\"}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value;" >/dev/null
docker compose start api worker
echo "Restored. Trading is PAUSED. The worker reconciles against Hyperliquid on start — check the dashboard before resuming."
