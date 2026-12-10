# Operations

## Daily use

- **Overview** shows:
  - mode (PAPER/LIVE) and trading state
  - equity, which is read from the exchange (or the paper ledger)
  - a chart of the account value (recorded every minute) over the last day, week, month or all of it;
    hover or use the arrow keys for values, or open it as a table
  - P&L
  - worker and API health
  - recent activity
- **Trader pages** compare the trader's own result on each trade you copied with your copy's: how
  often each made money, the trader's typical price move, and what a copy costs (fees plus worse
  prices than the trader got). When most of a trader's moves are smaller than that cost, small wins
  for them become losses for you, and the page says so.
- **Positions** shows each open copy's distance to its liquidation price (red when within the warning
  distance), and each closed copy's return on its margin.
- **Start trading / Pause / Resume / Emergency stop** are on the Overview page.
- Trading **never starts by itself**. After install, after a restore, or after any automatic
  pause, it waits for you.

## Automatic pauses (state `paused_entries`)

In this state, new entries are blocked and exits continue. The reason is shown on the Overview
and sent to Telegram.

| Cause | What to do |
|---|---|
| Daily loss / drawdown limit | Review. It is a new day at 00:00 UTC; for drawdown, use "Reset drawdown peak" if you withdrew funds. Then Resume. |
| N consecutive API failures | Check System health (Invo/HL reachable? credentials valid?). Then Resume. |
| Order with **unknown** status | Open the signal. Compare with Hyperliquid's order history. The worker keeps querying by cloid and resolves it when it can. |
| Position mismatch | Positions page: if the exchange is right (for example you traded manually), use **Adopt exchange size**; otherwise fix it on the exchange. Then Re-run reconciliation. |
| Credential expired | Settings → Connections. |

## Emergency stop

Overview → **Emergency stop**. You have to confirm. What happens depends on
`risk.emergencyBehavior`:

- **close_all** (default):
  1. The state becomes `emergency_stop` immediately.
  2. Every copied position (paper and live) is closed using the safe-close procedure: actual
     exchange size, reduce-only, no reversal.
  3. The result for each position is in the event log and on Telegram.
- **halt_only**: the state becomes `emergency_stop`. **Nothing is sent**, and automatic exits are
  suspended too. You manage positions yourself on Hyperliquid.

Exchange positions that the app did not open are **never** touched. Only **Resume** leaves
`emergency_stop`.

If the dashboard is unreachable, there are two command-line options:

```bash
docker compose exec worker node dist/cli/index.js pause   # pause entries
docker compose stop worker                                # stop all automation (positions stay open on the exchange!)
```

## Unfollowing a trader

The default is **manage until close**: copies stay open and the trader's exits are still
mirrored. The other options:
- **close immediately**: safe-close the copies now.
- **manual review**: automation stops for those positions, which are flagged for you.

The app unfollows on Invo once that trader has no open copies, so their exit signals keep
arriving. Blacklisting also prevents discovery from following them again.

## Positions needing review

The **Positions** page shows each copy next to its exchange position. Actions:
- **Close** sends a reduce-only market order.
- **Resume auto** returns the position to automatic management.
- **Mark closed** updates the database only, with no order sent. Use it only if the position no
  longer exists on the exchange.

## Recovery runbooks

| Situation | Steps |
|---|---|
| Worker crashed | Docker restarts it. On start it resolves in-flight orders by cloid, requeues interrupted signals and reconciles; anything ambiguous pauses entries. Check System → Events. |
| Server rebooted | Same as above (`restart: unless-stopped`). |
| Database lost | Restore the latest backup (BACKUP.md). Trading comes back paused. Reconciliation compares the restored state with the exchange and flags differences; positions opened after the backup show as *unmanaged* and are never touched automatically. Close or adopt them manually. |
| Lost `MASTER_KEY` | Set a new key and re-enter all credentials in Connections. |
| Invo changed its API | Ingestion errors show up in System health and Telegram. Entries pause after the threshold. Exits for known positions still work through Hyperliquid. Bump `INVO_APP_VERSION` if Invo rejects the app version; the daily version check alerts when Invo recommends or requires an upgrade. |

## Logs

```bash
docker compose logs -f worker        # trading engine (JSON; secrets redacted)
docker compose logs -f api
docker compose ps                    # health of every container
docker compose exec worker node dist/cli/index.js status
```

The full audit trail is in the dashboard:
- Settings → System: events, risk events, audit log, notifications
- each signal's page: timeline, decision, sizing, risk checks, orders

## Updating

`./deploy/scripts/update.sh` does the following:
1. backs up the database
2. runs `git pull`
3. rebuilds
4. restarts

Migrations run automatically, under an advisory lock.
