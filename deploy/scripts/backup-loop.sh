#!/bin/sh
# Runs inside the `backup` container: nightly pg_dump (custom format) with retention.
set -eu
mkdir -p /backups
echo "backup loop started: daily at ${BACKUP_HOUR_UTC}:00 UTC, keep ${BACKUP_RETENTION_DAYS} days"
while true; do
  if [ "$(date -u +%H)" = "$(printf '%02d' "$BACKUP_HOUR_UTC")" ] && [ ! -f "/backups/.done-$(date -u +%F)" ]; then
    f="/backups/copytrader-$(date -u +%Y%m%dT%H%M%SZ).dump"
    if pg_dump -h db -U copytrader -d copytrader -Fc -f "$f.tmp"; then
      mv "$f.tmp" "$f"; touch "/backups/.done-$(date -u +%F)"; echo "backup ok: $f"
    else
      rm -f "$f.tmp"; echo "BACKUP FAILED" >&2
    fi
    find /backups -name 'copytrader-*.dump' -mtime +"$BACKUP_RETENTION_DAYS" -delete
    find /backups -name '.done-*' -mtime +3 -delete
  fi
  sleep 300
done
