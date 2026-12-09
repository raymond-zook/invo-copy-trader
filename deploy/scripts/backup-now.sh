#!/usr/bin/env bash
# On-demand database backup: ./deploy/scripts/backup-now.sh  → backups/copytrader-<time>.dump
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p backups
f="backups/copytrader-$(date -u +%Y%m%dT%H%M%SZ)-manual.dump"
docker compose exec -T db pg_dump -U copytrader -d copytrader -Fc > "$f"
echo "Backup written: $f ($(du -h "$f" | cut -f1))"
echo "Copy it off the server, e.g.: scp root@SERVER:$(pwd)/$f ."
