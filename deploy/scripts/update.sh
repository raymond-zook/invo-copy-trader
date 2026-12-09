#!/usr/bin/env bash
# Update to the latest version: backup → pull → rebuild → restart. Trading state is preserved;
# the worker reconciles with Hyperliquid on start and pauses entries if anything is inconsistent.
set -euo pipefail
cd "$(dirname "$0")/../.."
./deploy/scripts/backup-now.sh
git pull --ff-only
docker compose build
docker compose up -d
docker compose ps
echo "Updated. Check the dashboard Overview → System health."
