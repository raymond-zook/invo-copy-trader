import { randomUUID } from 'node:crypto';
import type { Ctx } from '../core/context.js';
import { findBaseShortId } from '../invo/client.js';
import { errMsg } from '../lib/util.js';

/**
 * Record a copied open on Invo with the REAL source identifiers (the original code sent random
 * UUIDs). If any identifier is missing we do not fabricate one — the record is skipped and flagged.
 */
export async function recordOpenOnInvo(ctx: Ctx, positionId: string, info: { assetIndex: number; leverage: number; isolated: boolean; qtyBefore: string; qtyAfter: string; request: unknown; response: unknown; nonceMs: number }) {
  const s = await ctx.settings.getAll();
  const p = (await ctx.db.query(
    `SELECT p.*, sp.portfolio_id, sp.invo_user_id, sp.initial_update_id, sp.base_id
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
  const clientTxId = p.invo_client_tx_id ?? randomUUID();
  await ctx.db.query('UPDATE positions SET invo_client_tx_id=$2 WHERE id=$1', [positionId, clientTxId]);
  try {
    const resp = await ctx.invo.recordOpen({
      clientTxId,
      coin: p.coin,
      assetIndex: info.assetIndex,
      entry: { side: p.direction, marginMode: info.isolated ? 'isolated' : 'cross', leverage: info.leverage, tpPx: null, slPx: null },
      submission: { hlOrder: info.request, nonceMs: info.nonceMs, hlResponse: info.response },
      summary: { qtyBefore: info.qtyBefore, qtyAfter: info.qtyAfter, intendedLeverage: info.leverage },
      mimicMeta: {
        portfolioId: p.portfolio_id,
        creatorInvoUserId: p.invo_user_id,
        initialSourcePaperUpdateId: p.initial_update_id,
        sourcePaperTradeBaseId: p.base_id,
      },
    });
    const bsid = findBaseShortId(resp);
    await ctx.db.query(`UPDATE positions SET invo_record_status=$2, invo_base_short_id=$3, invo_record_error=$4 WHERE id=$1`,
      [positionId, bsid ? 'recorded' : 'id_unknown', bsid, bsid ? null : 'Invo did not return a baseShortId; Invo auto-detects HL closes']);
  } catch (e) {
    await ctx.db.query(`UPDATE positions SET invo_record_status='failed', invo_record_error=$2 WHERE id=$1`, [positionId, errMsg(e).slice(0, 500)]);
    await ctx.events.system('invo_record_failed', 'warn', `Recording copied position on Invo failed: ${errMsg(e)}`);
  }
}

export async function recordCloseOnInvo(ctx: Ctx, positionId: string, info: { assetIndex: number; qtyBefore: string; qtyAfter: string; request: unknown; response: unknown; nonceMs: number }) {
  const s = await ctx.settings.getAll();
  const p = (await ctx.db.query('SELECT mode, invo_base_short_id FROM positions WHERE id=$1', [positionId])).rows[0];
  if (!p || p.mode !== 'live' || !s.execution.invoRecordPositions || !ctx.invo || !p.invo_base_short_id) return;
  try {
    await ctx.invo.recordClose({
      clientTxId: randomUUID(), baseShortId: p.invo_base_short_id, assetIndex: info.assetIndex,
      submission: { hlOrder: info.request, nonceMs: info.nonceMs, hlResponse: info.response },
      summary: { qtyBefore: info.qtyBefore, qtyAfter: info.qtyAfter },
    });
  } catch (e) {
    await ctx.events.system('invo_record_failed', 'warn', `Recording close on Invo failed (Invo auto-detects HL closes): ${errMsg(e)}`);
  }
}
