import { randomUUID } from 'node:crypto';
import type { Ctx } from '../core/context.js';
import { findBaseShortId, findStringField, InvoApiError, type InvoSubmission, type RecordUpdatePayload } from '../invo/client.js';
import { errMsg } from '../lib/util.js';

/*
 * Reports copied LIVE positions to Invo the way Invo's own web app does ("PerpsRecorder" in
 * app.invoapp.com/main.dart.js):
 *   open      → /dex/position/create   (with mimicMeta linking the source trade)
 *   increase  → /dex/mimic/copy        (linked to the source update) — or /dex/position/update
 *   reduce    → /dex/mimic/copy        (linked to the source update) — or /dex/position/update
 *   close     → /dex/position/close
 * Reporting happens AFTER the exchange order has settled and never changes the trade: every failure
 * is caught, stored in invo_reports and logged. Nothing is sent in paper mode or when the
 * "Record copied positions on Invo" setting is off. Missing identifiers are never fabricated.
 */

type Kind = 'open' | 'increase' | 'reduce' | 'close';
/** Positions whose open Invo accepted; later reports attach to that record. */
const RECORDED = ['recorded', 'id_unknown'];

async function logReport(ctx: Ctx, r: { positionId: string; signalId: number | null; kind: Kind; endpoint: string; clientTxId: string; ok: boolean; httpStatus?: number | null; error?: string | null; response?: unknown }) {
  try {
    let resp = r.response === undefined ? null : JSON.stringify(r.response ?? null);
    if (resp && resp.length > 8000) resp = JSON.stringify({ truncated: true, text: resp.slice(0, 8000) });
    await ctx.db.query(
      `INSERT INTO invo_reports(position_id, signal_id, kind, endpoint, client_tx_id, ok, http_status, error, response)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [r.positionId, r.signalId, r.kind, r.endpoint, r.clientTxId, r.ok, r.httpStatus ?? null, r.error?.slice(0, 1000) ?? null, resp]);
  } catch { /* the report log is informational; never let it affect trading */ }
}

const httpStatus = (e: unknown) => (e instanceof InvoApiError ? e.status : null);

function submission(info: { request: unknown; response: unknown; nonceMs: number }): InvoSubmission {
  return { hlOrder: info.request, nonceMs: info.nonceMs, ...(info.response != null ? { hlResponse: info.response } : {}) };
}

async function enabled(ctx: Ctx, mode: string): Promise<boolean> {
  if (mode !== 'live' || !ctx.invo) return false;
  return (await ctx.settings.getAll()).execution.invoRecordPositions;
}

/**
 * Record a copied open on Invo with the REAL source identifiers (the original code sent random
 * UUIDs). If any identifier is missing we do not fabricate one — the record is skipped and flagged.
 */
export async function recordOpenOnInvo(ctx: Ctx, positionId: string, info: { assetIndex: number; leverage: number; isolated: boolean; qtyBefore: string | null; qtyAfter: string | null; request: unknown; response: unknown; nonceMs: number }, signalId: number | null = null) {
  const s = await ctx.settings.getAll();
  const p = (await ctx.db.query(
    `SELECT p.*, sp.portfolio_id, sp.invo_user_id, sp.initial_update_id, sp.base_id, sp.base_short_id AS source_base_short_id
       FROM positions p JOIN source_positions sp ON sp.id=p.source_position_id WHERE p.id=$1`, [positionId])).rows[0];
  if (!p) return;
  if (p.mode !== 'live' || !s.execution.invoRecordPositions) {
    await ctx.db.query(`UPDATE positions SET invo_record_status='not_required' WHERE id=$1`, [positionId]);
    return;
  }
  const missing = (['portfolio_id', 'invo_user_id', 'initial_update_id', 'base_id'] as const).filter(k => !p[k]);
  if (missing.length) {
    await ctx.db.query(`UPDATE positions SET invo_record_status='failed', invo_record_error=$2 WHERE id=$1`,
      [positionId, `missing source identifiers: ${missing.join(', ')} — not fabricated`]);
    return;
  }
  if (!ctx.invo) return;
  if (info.request == null) {
    await ctx.db.query(`UPDATE positions SET invo_record_status='failed', invo_record_error=$2 WHERE id=$1`,
      [positionId, 'the signed Hyperliquid order is not available — not recorded (never fabricated)']);
    return;
  }
  const clientTxId = p.invo_client_tx_id ?? randomUUID();
  await ctx.db.query('UPDATE positions SET invo_client_tx_id=$2 WHERE id=$1', [positionId, clientTxId]);
  const endpoint = '/dex/position/create';
  try {
    const resp = await ctx.invo.recordOpen({
      clientTxId,
      coin: p.coin,
      assetIndex: info.assetIndex,
      entry: { side: p.direction, marginMode: info.isolated ? 'isolated' : 'cross', leverage: info.leverage },
      submission: submission(info),
      // Invo's app leaves out quantities it does not know (a later retry does not)
      summary: { ...(info.qtyBefore != null ? { qtyBefore: info.qtyBefore } : {}), ...(info.qtyAfter != null ? { qtyAfter: info.qtyAfter } : {}), intendedLeverage: info.leverage },
      mimicMeta: {
        portfolioId: p.portfolio_id,
        creatorInvoUserId: p.invo_user_id,
        initialSourcePaperUpdateId: p.initial_update_id,
        sourcePaperTradeBaseId: p.base_id,
        ...(p.source_base_short_id ? { sourcePaperTradeBaseShortId: p.source_base_short_id } : {}),
      },
    });
    // Invo's app reads { positionRecordId, eventId, cloids, oids } from this reply.
    const recordId = findStringField(resp, 'positionRecordId');
    const bsid = findBaseShortId(resp);
    await ctx.db.query(
      `UPDATE positions SET invo_record_status='recorded', invo_position_record_id=$2, invo_base_short_id=$3, invo_record_error=NULL WHERE id=$1`,
      [positionId, recordId, bsid]);
    await logReport(ctx, { positionId, signalId, kind: 'open', endpoint, clientTxId, ok: true, response: resp });
  } catch (e) {
    await ctx.db.query(`UPDATE positions SET invo_record_status='failed', invo_record_error=$2 WHERE id=$1`, [positionId, errMsg(e).slice(0, 500)]);
    await logReport(ctx, { positionId, signalId, kind: 'open', endpoint, clientTxId, ok: false, httpStatus: httpStatus(e), error: errMsg(e) });
    await ctx.events.system('invo_record_failed', 'warn', `Recording copied position on Invo failed: ${errMsg(e)}`);
  }
}

/**
 * Record an increase or partial reduction of a copied position. When the change follows a specific
 * update of the source trade, it is sent as Invo's mimic of that update (/dex/mimic/copy), so Invo
 * links it to the trader's update like the Mimic button does. If Invo REJECTS that (4xx), the same
 * change is sent as a plain edit (/dex/position/update, same clientTxId). A timeout or 5xx is not
 * retried another way, because Invo may already have stored it.
 */
export async function recordUpdateOnInvo(ctx: Ctx, positionId: string,
  source: { signalId: number | null; updateId: string | null; baseShortId: string | null } | null,
  info: { kind: 'increase' | 'reduce'; assetIndex: number; qtyBefore: string; qtyAfter: string; leverage: number | null; submissions: { request: unknown; response: unknown; nonceMs: number }[] }) {
  const p = (await ctx.db.query('SELECT mode, coin, invo_record_status, invo_base_short_id FROM positions WHERE id=$1', [positionId])).rows[0];
  if (!p || !(await enabled(ctx, p.mode)) || !RECORDED.includes(p.invo_record_status)) return; // Invo never saw the open: nothing to attach to
  const subs = info.submissions.filter(x => x.request != null);
  if (!subs.length) return; // Invo's app never records an edit without the order it placed
  const clientTxId = randomUUID();
  const signalId = source?.signalId ?? null;
  const update: RecordUpdatePayload = {
    clientTxId,
    ...(p.invo_base_short_id ? { baseShortId: p.invo_base_short_id } : {}),
    coin: p.coin,
    assetIndex: info.assetIndex,
    submissions: subs.map(x => ({ kind: info.kind === 'increase' ? 'size_increase' as const : 'size_reduce' as const, ...submission(x) })),
    summary: { qtyBefore: info.qtyBefore, qtyAfter: info.qtyAfter, ...(info.leverage ? { intendedLeverage: info.leverage } : {}) },
  };
  if (source?.updateId && source.baseShortId) {
    const endpoint = '/dex/mimic/copy';
    try {
      const resp = await ctx.invo!.mimicCopy({ investmentId: source.updateId, investmentBaseShortId: source.baseShortId, updateType: info.kind === 'increase' ? 'increase' : 'decrease' }, update);
      await logReport(ctx, { positionId, signalId, kind: info.kind, endpoint, clientTxId, ok: true, response: resp });
      return;
    } catch (e) {
      const st = httpStatus(e);
      await logReport(ctx, { positionId, signalId, kind: info.kind, endpoint, clientTxId, ok: false, httpStatus: st, error: errMsg(e) });
      if (st === null || st < 400 || st >= 500) {
        await ctx.events.system('invo_record_failed', 'warn', `Recording ${info.kind} of ${p.coin} on Invo failed (outcome unclear, not resent): ${errMsg(e)}`);
        return;
      }
      // rejected outright → fall through to the plain edit
    }
  }
  const endpoint = '/dex/position/update';
  try {
    const resp = await ctx.invo!.recordUpdate(update);
    await logReport(ctx, { positionId, signalId, kind: info.kind, endpoint, clientTxId, ok: true, response: resp });
  } catch (e) {
    await logReport(ctx, { positionId, signalId, kind: info.kind, endpoint, clientTxId, ok: false, httpStatus: httpStatus(e), error: errMsg(e) });
    await ctx.events.system('invo_record_failed', 'warn', `Recording ${info.kind} of ${p.coin} on Invo failed: ${errMsg(e)}`);
  }
}

export async function recordCloseOnInvo(ctx: Ctx, positionId: string, info: { assetIndex: number; qtyBefore: string; qtyAfter: string; request: unknown; response: unknown; nonceMs: number }, signalId: number | null = null) {
  const p = (await ctx.db.query('SELECT mode, invo_record_status, invo_base_short_id FROM positions WHERE id=$1', [positionId])).rows[0];
  if (!p || !(await enabled(ctx, p.mode)) || !RECORDED.includes(p.invo_record_status) || info.request == null) return;
  const clientTxId = randomUUID();
  const endpoint = '/dex/position/close';
  try {
    // baseShortId is optional, as in Invo's app: Invo's create reply does not return one.
    const resp = await ctx.invo!.recordClose({
      clientTxId, ...(p.invo_base_short_id ? { baseShortId: p.invo_base_short_id } : {}), assetIndex: info.assetIndex,
      submission: submission(info),
      summary: { qtyBefore: info.qtyBefore, qtyAfter: info.qtyAfter },
    });
    await logReport(ctx, { positionId, signalId, kind: 'close', endpoint, clientTxId, ok: true, response: resp });
  } catch (e) {
    await logReport(ctx, { positionId, signalId, kind: 'close', endpoint, clientTxId, ok: false, httpStatus: httpStatus(e), error: errMsg(e) });
    await ctx.events.system('invo_record_failed', 'warn', `Recording close on Invo failed: ${errMsg(e)}`);
  }
}
