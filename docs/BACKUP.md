# Backup & restore

## What to back up

1. **The database.** It holds all history, settings and encrypted credentials. It is backed up
   automatically.
2. **The `MASTER_KEY` line from `.env`.** Without it, the credentials stored in the database
   can't be decrypted. Keep it in a password manager, **not** next to the database backups.

## Automatic backups

The `backup` container runs `pg_dump -Fc` every night at `BACKUP_HOUR_UTC` (default 03:00) into
`./backups/` and keeps them for `BACKUP_RETENTION_DAYS` days (default 14).

Copy the backups off the server regularly, for example from your PC:
`scp root@SERVER:/opt/copytrader/backups/*.dump .`
You can also enable Hetzner's server backups (+20% of the server price).

## Manual backup

```bash
cd /opt/copytrader && ./deploy/scripts/backup-now.sh
```

## Restore

```bash
cd /opt/copytrader && ./deploy/scripts/restore.sh backups/copytrader-YYYYMMDDTHHMMSSZ.dump
```

The script works as follows:
1. Asks you to type `RESTORE`.
2. Stops the API and worker.
3. Replaces the database.
4. **Sets trading to paused.**
5. Restarts.

On startup the worker reconciles against Hyperliquid:
- Copies that were closed in the meantime are marked closed (`closed_externally`).
- Exchange positions the backup doesn't know about are listed as unmanaged.

**Nothing is reopened.** Review the Positions page, then Start trading.

## Moving to a new server

1. Install on the new server (DEPLOYMENT.md) **with the same `MASTER_KEY`** in `.env`.
2. **Stop the worker on the old server first** (`docker compose stop worker`). Two workers on the
   same account would both trade.
3. Copy the latest dump over and run `restore.sh`.
