import { type Ctx, exchangeFor } from '../core/context.js';
import { activePositions, markClosedExternally } from './manager.js';
import { Executor } from '../execution/executor.js';
import type { TradingMode } from '../exchange/types.js';
import { errMsg } from '../lib/util.js';
import { n } from '../db/pool.js';

export interface CoinReconcile {
  coin: string;
  expected: number;       // Σ signed sizes of active copies
  actual: number;         // exchange szi
  status: 'ok' | 'closed_externally' | 'unmanaged' | 'mismatch' | 'in_flight';
  note?: string;
}

export interface ReconcileReport {
  mode: TradingMode;
  at: string;
  ok: boolean;
  blocked: boolean;
  coins: CoinReconcile[];
  error?: string;
}

/**
 * Resolve orders whose outcome is unknown (crash mid-submission, timeouts). Must run before
 * reconciliation and before any new order on an affected position.
 */
export async function recoverInflightOrders(ctx: Ctx): Promise<{ resolved: number; stillUnknown: number }> {
  const rows = (await ctx.db.query(
    `SELECT id, cloid, mode, size, submitted_at, created_at FROM orders WHERE status IN ('pending','submitting','unknown','resting') ORDER BY created_at`)).rows;
  const exec = new Executor(ctx);
  let resolved = 0, stillUnknown = 0;
  for (const o of rows) {
    let ex;
    try { ex = exchangeFor(ctx, o.mode); } catch { stillUnknown++; continue; }
    try {
      const st = await ex.queryOrderByCloid(o.cloid);
      const ageMs = Date.now() - new Date(o.submitted_at ?? o.created_at).getTime();
      if (st.found && st.state !== 'open') {
        const size = n(o.size)!;
        await exec.finalizeOrder(o.id, {
          outcome: st.filledSize > 0 ? (st.filledSize + 1e-12 < size ? 'partially_filled' : 'filled') : 'rejected',
          filledSize: st.filledSize, avgPx: st.avgPx, oid: st.oid, error: st.filledSize > 0 ? null : `order ${st.state} (recovered)`, ambiguous: false, raw: st.raw,
        });
        resolved++;
      } else if (st.found && st.state === 'open') {
        await ex.cancelByCloid((await ctx.db.query('SELECT coin FROM orders WHERE id=$1', [o.id])).rows[0].coin, o.cloid);
        stillUnknown++;
      } else if (ageMs > 120_000) {
        // Not known to the exchange 2 minutes after submission: an IOC order was never placed.
        await exec.finalizeOrder(o.id, { outcome: 'rejected', filledSize: 0, avgPx: null, oid: null, error: 'not found on exchange (never placed)', ambiguous: false, raw: st.raw });
        await ctx.db.query(`UPDATE orders SET status='failed' WHERE id=$1`, [o.id]);
        resolved++;
      } else {
        stillUnknown++;
      }
    } catch (e) {
      stillUnknown++;
      await ctx.events.system('order_recovery_error', 'warn', `Could not resolve order ${o.cloid}: ${errMsg(e)}`);
    }
  }
  // Copies stuck in 'opening' with no orders at all (crash between insert and submit) → failed.
  await ctx.db.query(
    `UPDATE positions p SET status='failed', closed_at=now(), close_reason='no order submitted (recovered after restart)'
      WHERE status='opening' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.position_id=p.id)
        AND opened_at < now() - interval '30 seconds'`);
  // Copies in 'opening' whose orders are all final: open if filled, failed otherwise.
  await ctx.db.query(
    `UPDATE positions p SET status = CASE WHEN p.size > 0 THEN 'open' ELSE 'failed' END,
            closed_at = CASE WHEN p.size > 0 THEN NULL ELSE now() END
      WHERE status='opening' AND EXISTS (SELECT 1 FROM orders o WHERE o.position_id=p.id)
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.position_id=p.id AND o.status IN ('pending','submitting','unknown','resting'))`);
  await ctx.db.query(`UPDATE positions p SET status='open' WHERE status='closing' AND size > 0
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.position_id=p.id AND o.status IN ('pending','submitting','unknown','resting'))`);
  return { resolved, stillUnknown };
}

/** Signals left 'processing' by a crash: finish them from their orders, or reprocess if nothing was sent. */
export async function recoverProcessingSignals(ctx: Ctx): Promise<number> {
  const rows = (await ctx.db.query(`SELECT id FROM signals WHERE status IN ('processing','accepted')`)).rows;
  for (const r of rows) {
    const orders = (await ctx.db.query(`SELECT status, filled_size FROM orders WHERE signal_id=$1`, [r.id])).rows;
    if (!orders.length) {
      await ctx.db.query(`UPDATE signals SET status='detected', status_reason='requeued after restart' WHERE id=$1`, [r.id]);
      await ctx.db.query(`INSERT INTO signal_events(signal_id, to_status, message) VALUES ($1,'detected','requeued after restart (no order had been sent)')`, [r.id]);
      continue;
    }
    const inflight = orders.some(o => ['pending', 'submitting', 'unknown', 'resting'].includes(o.status));
    const filled = orders.reduce((s, o) => s + (n(o.filled_size) ?? 0), 0);
    const status = inflight ? 'needs_review' : filled > 0 ? 'executed' : 'failed';
    const reason = inflight ? 'order still unresolved after restart' : 'completed from order records after restart';
    await ctx.db.query(`UPDATE signals SET status=$2, status_reason=$3, processed_at=now() WHERE id=$1`, [r.id, status, reason]);
    await ctx.db.query(`INSERT INTO signal_events(signal_id, to_status, message) VALUES ($1,$2,$3)`, [r.id, status, reason]);
  }
  return rows.length;
}

/**
 * Compare the exchange with stored copies. Never opens anything. Closes nothing.
 * Copies whose exchange position vanished are marked closed externally; any other
 * discrepancy blocks new entries for that mode and alerts the user.
 */
export async function reconcile(ctx: Ctx, mode: TradingMode): Promise<ReconcileReport> {
  const at = new Date().toISOString();
  const tolPct = (await ctx.settings.getAll()).execution.reconcileTolerancePct / 100;
  let report: ReconcileReport;
  try {
    const ex = exchangeFor(ctx, mode);
    const [acct, meta] = await Promise.all([ex.getAccount(), ex.getMeta()]);
    await ctx.state.markSync('hyperliquid', true);
    const positions = await activePositions(ctx.db, mode);
    const inflight = new Set((await ctx.db.query(
      `SELECT DISTINCT coin FROM orders WHERE mode=$1 AND status IN ('pending','submitting','unknown','resting')`, [mode])).rows.map(r => r.coin));
    const coins = new Set<string>([...positions.map(p => p.coin), ...acct.positions.map(p => p.coin)]);
    const out: CoinReconcile[] = [];
    for (const coin of coins) {
      const copies = positions.filter(p => p.coin === coin);
      const expected = copies.reduce((s, p) => s + (p.direction === 'long' ? 1 : -1) * p.size, 0);
      const actual = acct.positions.find(p => p.coin === coin)?.szi ?? 0;
      const szDec = meta.find(m => m.name === coin)?.szDecimals ?? 4;
      const lot = 10 ** -szDec;
      const tol = Math.max(lot * 1.01, Math.abs(expected) * tolPct);
      if (inflight.has(coin)) { out.push({ coin, expected, actual, status: 'in_flight', note: 'orders in flight; compared next cycle' }); continue; }
      if (Math.abs(expected - actual) <= tol && (expected === 0 || Math.sign(expected) === Math.sign(actual) || Math.abs(actual) < lot)) {
        out.push({ coin, expected, actual, status: 'ok' });
        await ctx.db.query(`UPDATE positions SET last_synced_at=now() WHERE mode=$1 AND coin=$2 AND status IN ('open','needs_review')`, [mode, coin]);
        continue;
      }
      if (Math.abs(actual) < lot && expected !== 0) {
        for (const p of copies.filter(c => c.status !== 'opening')) {
          await markClosedExternally(ctx.db, p, 'exchange position no longer exists (liquidated or closed outside the app)');
        }
        await ctx.events.system('position_closed_externally', 'warn', `${coin}: copies marked closed — no position on exchange`);
        await ctx.events.notify('reconcile_mismatch', `${coin} position is gone from Hyperliquid (liquidation or manual close). Copies marked closed.`);
        out.push({ coin, expected, actual, status: 'closed_externally' });
        continue;
      }
      if (expected === 0) {
        out.push({ coin, expected, actual, status: 'unmanaged', note: 'exchange position not opened by this app — left untouched; entries on this coin blocked' });
        continue;
      }
      out.push({ coin, expected, actual, status: 'mismatch', note: `difference ${(actual - expected).toPrecision(6)} exceeds tolerance ${tol.toPrecision(4)}` });
    }
    const mismatches = out.filter(c => c.status === 'mismatch');
    report = { mode, at, ok: mismatches.length === 0, blocked: mismatches.length > 0, coins: out };
    if (mismatches.length) {
      const prev = await ctx.state.get<ReconcileReport>('reconcile_status');
      if (!prev?.blocked) {
        await ctx.events.system('reconcile_mismatch', 'critical', `Exchange/app position mismatch: ${mismatches.map(m => `${m.coin} app=${m.expected} exchange=${m.actual}`).join(', ')}. New entries blocked until resolved.`);
        await ctx.events.notify('reconcile_mismatch', `Position mismatch ${mismatches.map(m => m.coin).join(', ')} — new entries paused. Open Positions → Reconcile.`);
      }
    }
  } catch (e) {
    await ctx.state.markSync('hyperliquid', false, errMsg(e));
    report = { mode, at, ok: false, blocked: true, coins: [], error: `exchange state unavailable: ${errMsg(e)}` };
  }
  await ctx.state.set('reconcile_status', report);
  await ctx.state.markSync('reconcile', report.ok, report.error);
  await ctx.events.publish({ type: 'reconcile', ok: report.ok });
  return report;
}

/**
 * Accept the exchange as truth for a mismatched coin: scale copies on that coin to the
 * actual size (same direction only). Used from the dashboard after a human review.
 */
export async function adoptExchangeSize(ctx: Ctx, mode: TradingMode, coin: string, actor: string): Promise<string> {
  const ex = exchangeFor(ctx, mode);
  const acct = await ex.getAccount();
  const actual = acct.positions.find(p => p.coin === coin)?.szi ?? 0;
  const copies = (await activePositions(ctx.db, mode)).filter(p => p.coin === coin && p.size > 0);
  if (!copies.length) throw new Error('no copies on this coin');
  const expected = copies.reduce((s, p) => s + (p.direction === 'long' ? 1 : -1) * p.size, 0);
  if (actual === 0) {
    for (const p of copies) await markClosedExternally(ctx.db, p, `adopted exchange state by ${actor}`);
    return 'all copies marked closed';
  }
  if (Math.sign(actual) !== Math.sign(expected)) throw new Error('exchange direction differs from copies — close manually on Hyperliquid, then adopt');
  const f = Math.abs(actual) / Math.abs(expected);
  for (const p of copies) {
    const ns = p.size * f;
    await ctx.db.query(`UPDATE positions SET size=$2, status='open' WHERE id=$1`, [p.id, ns]);
    await ctx.db.query(`INSERT INTO position_updates(position_id, kind, size_before, size_after, note) VALUES ($1,'reconcile_adjust',$2,$3,$4)`,
      [p.id, p.size, ns, `scaled to exchange size by ${actor}`]);
  }
  await ctx.events.audit(actor, 'reconcile.adopt', coin, { mode, factor: f });
  await reconcile(ctx, mode);
  return `scaled ${copies.length} copies by ${f.toFixed(4)}`;
}
