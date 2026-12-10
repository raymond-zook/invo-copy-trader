import type pg from 'pg';
import { n, withTx } from '../db/pool.js';
import { type Ctx, exchangeFor } from '../core/context.js';
import { loweredNote, resolveLeverage } from '../copy/leverage.js';
import { fitWithinTraderLimit, sizeAdjustment, sizeNewPosition, type SizingParams } from '../copy/sizing.js';
import { evaluateEntryRisk, type RiskCheck } from '../risk/engine.js';
import { dailyPnl, peakEquity } from '../risk/metrics.js';
import { Executor, type ExecutionOutcome } from '../execution/executor.js';
import { activePositions, closeOrReduce, computeExposure, mapPosition, markClosedExternally, type PositionRow } from '../positions/manager.js';
import { recordCloseOnInvo, recordOpenOnInvo, recordUpdateOnInvo } from '../positions/invo-record.js';
import { TraderOverride, type AllSettings } from '../settings/schema.js';
import { resolveTraderLimits, type TraderLimits } from '../risk/trader-limits.js';
import { profileOf, saveProfile } from '../traders/profile.js';
import { describeReturn, positionReturn } from '../positions/returns.js';
import type { AccountState, AssetMeta, TradingMode } from '../exchange/types.js';
import { errMsg, fmtNum, traderLabel } from '../lib/util.js';

export type SignalStatus = 'detected' | 'processing' | 'accepted' | 'rejected' | 'executed' | 'partially_executed' | 'failed' | 'needs_review' | 'ignored';

interface SignalRow {
  id: number; source_event_key: string; trader_id: string | null; invo_user_id: string | null; portfolio_id: string | null;
  source_post_id: string | null; source_update_id: string | null; source_base_id: string | null; source_base_short_id: string | null;
  coin: string | null; direction: 'long' | 'short' | null; event_type: string; source_leverage: number | null;
  source_entry_price: number | null; source_closing_price: number | null; source_size: number | null; verified: boolean;
  signal_time: Date | null; detected_at: Date; origin: string; attempts: number; raw: any;
}

function mapSignal(r: any): SignalRow {
  return {
    ...r, source_leverage: n(r.source_leverage), source_entry_price: n(r.source_entry_price),
    source_closing_price: n(r.source_closing_price), source_size: n(r.source_size),
  };
}

export type EventType = 'open' | 'increase' | 'reduce' | 'close' | 'none';

interface Decision {
  decision: 'accept' | 'reject' | 'review';
  reasons: string[];
  sizing?: unknown;
  riskChecks?: RiskCheck[];
  deviations?: string[];
}

/**
 * Turns durable source signals into copy actions, one at a time, in id order.
 * Every path ends in a terminal signal status with a recorded reason.
 */
export class SignalProcessor {
  private executor: Executor;
  constructor(private ctx: Ctx) { this.executor = new Executor(ctx); }

  /** Claim and process the next ready signal. Returns false when the queue is empty. */
  async processNext(): Promise<boolean> {
    const claimed = await withTx(this.ctx.db, async c => {
      const r = (await c.query(
        `SELECT * FROM signals WHERE status='detected' AND (not_before IS NULL OR not_before <= now())
          ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
      if (!r) return null;
      await c.query(`UPDATE signals SET status='processing', attempts=attempts+1 WHERE id=$1`, [r.id]);
      await c.query(`INSERT INTO signal_events(signal_id, from_status, to_status) VALUES ($1,'detected','processing')`, [r.id]);
      return mapSignal(r);
    });
    if (!claimed) return false;
    try {
      await this.handle(claimed);
    } catch (e) {
      // unexpected error: leave a precise trail and park the signal for review — never silently drop it
      await this.finish(claimed.id, 'needs_review', `processing error: ${errMsg(e)}`);
      await this.ctx.events.system('signal_processing_error', 'error', `Signal ${claimed.id} failed unexpectedly: ${errMsg(e)}`);
      await this.ctx.events.notify('execution_failed', `Signal #${claimed.id} (${claimed.coin}) needs review: ${errMsg(e)}`);
    }
    return true;
  }

  async drain(max = 100): Promise<number> {
    let i = 0;
    while (i < max && (await this.processNext())) i++;
    return i;
  }

  async finish(id: number, status: SignalStatus, reason: string | null, data?: unknown) {
    await this.ctx.db.query(`UPDATE signals SET status=$2, status_reason=$3, processed_at=now() WHERE id=$1`, [id, status, reason]);
    await this.ctx.db.query(`INSERT INTO signal_events(signal_id, from_status, to_status, message, data) VALUES ($1,'processing',$2,$3,$4)`,
      [id, status, reason, data === undefined ? null : JSON.stringify(data)]);
    await this.ctx.events.publish({ type: 'signal', id, status });
  }

  private async defer(id: number, reason: string, seconds: number) {
    await this.ctx.db.query(`UPDATE signals SET status='detected', status_reason=$2, not_before=now() + ($3 || ' seconds')::interval WHERE id=$1`, [id, reason, String(seconds)]);
    await this.ctx.db.query(`INSERT INTO signal_events(signal_id, from_status, to_status, message) VALUES ($1,'processing','detected',$2)`, [id, `deferred: ${reason}`]);
  }

  private async decide(signalId: number, d: Decision) {
    await this.ctx.db.query(
      `INSERT INTO copy_decisions(signal_id, decision, reasons, sizing, risk_checks, deviations) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (signal_id) DO UPDATE SET decision=$2, reasons=$3, sizing=$4, risk_checks=$5, deviations=$6, created_at=now()`,
      [signalId, d.decision, JSON.stringify(d.reasons), d.sizing ? JSON.stringify(d.sizing) : null,
        d.riskChecks ? JSON.stringify(d.riskChecks) : null, JSON.stringify(d.deviations ?? [])]);
    if (d.decision === 'accept' && d.deviations?.length) {
      await this.ctx.events.risk('deviation', 'info', `Signal ${signalId}: ${d.deviations.join('; ')}`, signalId, d.deviations);
    }
  }

  private async reject(s: SignalRow, reasons: string[], extra: Partial<Decision> = {}, notify = true) {
    await this.decide(s.id, { decision: 'reject', reasons, ...extra });
    await this.finish(s.id, 'rejected', reasons.join('; '));
    if (extra.riskChecks) await this.ctx.events.risk('signal_rejected', 'info', `Signal ${s.id} ${s.coin} rejected: ${reasons.join('; ')}`, s.id);
    if (notify) await this.ctx.events.notify('trade_rejected',
      `⛔ Not copied: ${await this.nameOf(s.invo_user_id)}${['open', 'increase', 'reduce', 'close'].includes(s.event_type) ? ` ${s.event_type}` : ''} ${(s.direction ?? '').toUpperCase()} ${s.coin ?? ''} — ${reasons.join('; ')}`);
  }

  /** "@username" of a trader by Invo user id or app trader id (for notifications). */
  private async nameOf(invoUserId: string | null, traderId?: string | null): Promise<string> {
    const r = (await this.ctx.db.query(
      `SELECT username, invo_user_id FROM traders WHERE ($1::text IS NOT NULL AND invo_user_id=$1) OR ($2::uuid IS NOT NULL AND id=$2) LIMIT 1`,
      [invoUserId, traderId ?? null])).rows[0];
    return traderLabel(r?.username, r?.invo_user_id ?? invoUserId);
  }

  // ───────────────────────────── main dispatcher ─────────────────────────────

  async handle(s: SignalRow): Promise<void> {
    const settings = await this.ctx.settings.getAll();
    if (s.source_base_id === null || s.coin === null || s.direction === null || s.invo_user_id === null) {
      return this.finish(s.id, 'ignored', 'signal lacks source identifiers');
    }
    const trader = await this.ensureTrader(s.invo_user_id, s.raw);
    if (!s.trader_id) await this.ctx.db.query('UPDATE signals SET trader_id=$2 WHERE id=$1', [s.id, trader.id]);

    const { event, sourcePositionId, sizeBefore } = await this.classify(s, trader.id);
    await this.ctx.db.query('UPDATE signals SET event_type=$2, source_size_before=$3 WHERE id=$1', [s.id, event === 'none' ? 'unknown' : event, sizeBefore]);
    const copies = (await this.ctx.db.query(
      `SELECT * FROM positions WHERE source_position_id=$1 AND status IN ('opening','open','closing','needs_review') ORDER BY opened_at`,
      [sourcePositionId])).rows.map(mapPosition);

    // "Trader activity" alert: real changes only, and only for traders followed in this app (or whose
    // positions we still hold), not everyone the Invo account follows.
    if (event !== 'none') {
      const followed = copies.length > 0 || !!(await this.ctx.db.query(
        `SELECT 1 FROM followed_traders WHERE trader_id=$1 AND status='active'`, [trader.id])).rows[0];
      if (followed) await this.ctx.events.notify('source_signal', sourceSignalMessage(event, s, trader.username ?? s.invo_user_id, sizeBefore));
    }

    if (event === 'none') {
      if (copies.length) {
        return this.finish(s.id, 'ignored', 'update with no detectable size change (source size not provided or unchanged)');
      }
      return this.finish(s.id, 'ignored', 'no position change detected and no copy held');
    }

    // In-flight copy (open order unresolved): wait for recovery instead of acting on unknown state.
    if (copies.some(p => p.status === 'opening' || p.status === 'closing')) {
      if (s.attempts >= 30) return this.finish(s.id, 'needs_review', 'copy position stuck in transitional state');
      return this.defer(s.id, 'copy position has an order in flight', 10);
    }

    if (event === 'open') return this.handleOpen(s, settings, trader, sourcePositionId, copies);
    if (event === 'increase') return this.handleIncrease(s, settings, trader, copies, sizeBefore);
    if (event === 'reduce') return this.handleReduce(s, settings, copies, sizeBefore);
    return this.handleClose(s, settings, copies);
  }

  /** Map the event onto the stored source-position state (open / increase / reduce / close). */
  private async classify(s: SignalRow, traderId: string): Promise<{ event: EventType; sourcePositionId: string; sizeBefore: number | null }> {
    return withTx(this.ctx.db, async c => {
      const sp = (await c.query('SELECT * FROM source_positions WHERE base_id=$1 FOR UPDATE', [s.source_base_id])).rows[0];
      const isClose = s.event_type === 'close';
      if (!sp) {
        const ins = (await c.query(
          `INSERT INTO source_positions(trader_id, invo_user_id, portfolio_id, base_id, base_short_id, initial_update_id, coin, direction, leverage, entry_price, last_size, status, opened_at, closed_at, closing_price, last_raw)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
          [traderId, s.invo_user_id, s.portfolio_id, s.source_base_id, s.source_base_short_id, s.source_update_id, s.coin, s.direction,
            s.source_leverage, s.source_entry_price, s.source_size, isClose ? 'closed' : 'open', s.signal_time,
            isClose ? s.signal_time ?? new Date() : null, s.source_closing_price, JSON.stringify(s.raw)])).rows[0];
        return { event: isClose ? 'close' : 'open', sourcePositionId: ins.id, sizeBefore: null };
      }
      const prev = n(sp.last_size);
      if (isClose) {
        await c.query(`UPDATE source_positions SET status='closed', closed_at=COALESCE($2, now()), closing_price=$3, last_update_at=now(), last_raw=$4 WHERE id=$1`,
          [sp.id, s.signal_time, s.source_closing_price, JSON.stringify(s.raw)]);
        return { event: 'close', sourcePositionId: sp.id, sizeBefore: prev };
      }
      if (sp.status === 'closed') return { event: 'none', sourcePositionId: sp.id, sizeBefore: prev };
      await c.query(`UPDATE source_positions SET last_size=COALESCE($2,last_size), leverage=COALESCE($3,leverage), base_short_id=COALESCE(base_short_id,$4),
          portfolio_id=COALESCE(portfolio_id,$5), last_update_at=now(), last_raw=$6 WHERE id=$1`,
        [sp.id, s.source_size, s.source_leverage, s.source_base_short_id, s.portfolio_id, JSON.stringify(s.raw)]);
      if (prev === null || s.source_size === null) return { event: 'none', sourcePositionId: sp.id, sizeBefore: prev };
      const rel = Math.abs(s.source_size - prev) / Math.max(prev, 1e-12);
      if (rel < 1e-9) return { event: 'none', sourcePositionId: sp.id, sizeBefore: prev };
      return { event: s.source_size > prev ? 'increase' : 'reduce', sourcePositionId: sp.id, sizeBefore: prev };
    });
  }

  private async ensureTrader(invoUserId: string, raw: any): Promise<{ id: string; username: string | null }> {
    const username = raw?.update?.owner?.username ?? raw?.owner?.username ?? null;
    const r = await this.ctx.db.query(
      `INSERT INTO traders(invo_user_id, username) VALUES ($1,$2)
       ON CONFLICT (invo_user_id) DO UPDATE SET username=COALESCE(traders.username, EXCLUDED.username) RETURNING id, username`,
      [invoUserId, username]);
    // the post carries the trader's current profile photo (stored only when it changed)
    await saveProfile(this.ctx.db, invoUserId, profileOf(raw?.update?.owner ?? raw?.owner)).catch(() => false);
    return r.rows[0];
  }

  private async traderStatus(traderId: string) {
    const r = (await this.ctx.db.query(
      `SELECT f.status, f.copy_enabled, f.settings_override, b.trader_id IS NOT NULL AS blacklisted
         FROM traders t LEFT JOIN followed_traders f ON f.trader_id=t.id LEFT JOIN blacklisted_traders b ON b.trader_id=t.id
        WHERE t.id=$1`, [traderId])).rows[0];
    const override = TraderOverride.safeParse(r?.settings_override ?? {});
    return {
      followed: r?.status === 'active', copyEnabled: r?.copy_enabled !== false, blacklisted: !!r?.blacklisted,
      override: override.success ? override.data : {},
    };
  }

  /**
   * Which of a trader's portfolios are copied: the portfolios you follow (followed_portfolios), plus,
   * unless followed_traders.copy_other_portfolios is off, trades they post from any other portfolio.
   * Posts from deleted portfolios carry no portfolio, so it is looked up with /dex/trade, which
   * returns the trade's portfolioId. When it cannot be determined the trade is not copied.
   * Not notified: skipping a portfolio is the user's choice, and a martingale ladder would spam.
   */
  private async portfolioCheck(s: SignalRow, traderId: string, sourcePositionId: string): Promise<{ result: 'ok' } | { result: 'skip' | 'retry'; reason: string }> {
    const other = (await this.ctx.db.query(`SELECT copy_other_portfolios FROM followed_traders WHERE trader_id=$1`, [traderId])).rows[0]?.copy_other_portfolios;
    if (other !== false) return { result: 'ok' };
    const sel: string[] = (await this.ctx.db.query(
      `SELECT portfolio_id FROM followed_portfolios WHERE trader_id=$1 AND status='active'`, [traderId])).rows.map(r => r.portfolio_id);
    let pf = s.portfolio_id;
    if (!pf && this.ctx.invo && s.source_base_short_id) {
      try {
        const r: any = await this.ctx.invo.getTradeUpdates([{ baseShortId: s.source_base_short_id, mimicStartedAt: (s.signal_time ?? s.detected_at).toISOString() }]);
        const items: any[] = Array.isArray(r?.data) ? r.data : [];
        const hit = items.find(i => i?.investmentBaseShortId === s.source_base_short_id);
        pf = hit?.portfolioId != null ? String(hit.portfolioId) : null;
      } catch (e) {
        if (s.attempts < 4) return { result: 'retry', reason: `asking Invo which portfolio the trade is in failed: ${errMsg(e)}` };
      }
      if (pf) {
        await this.ctx.db.query(`UPDATE signals SET portfolio_id=$2 WHERE id=$1`, [s.id, pf]);
        await this.ctx.db.query(`UPDATE source_positions SET portfolio_id=COALESCE(portfolio_id,$2) WHERE id=$1`, [sourcePositionId, pf]);
      }
    }
    if (!pf) return { result: 'skip', reason: 'could not tell which portfolio this trade is in; only the portfolios you follow are copied for this trader' };
    if (sel.includes(pf)) return { result: 'ok' };
    const title = String(s.raw?.update?.portfolio?.title ?? '').trim();
    return { result: 'skip', reason: `${title ? `portfolio "${title}"` : `a portfolio (${pf})`} is not one you follow for this trader` };
  }

  // ───────────────────────────── entries ─────────────────────────────

  private async entryContext(mode: TradingMode, coin: string) {
    const ex = exchangeFor(this.ctx, mode);
    let asset: AssetMeta | null = null;
    try { asset = await ex.getAsset(coin); } catch { asset = null; }
    const [mids, account] = await Promise.all([ex.getMids(), ex.getAccount()]);
    return { ex, asset, mids, account };
  }

  private async handleOpen(s: SignalRow, st: AllSettings, trader: { id: string; username: string | null }, sourcePositionId: string, copies: PositionRow[]) {
    const mode = st.trading.mode;
    const ts = await this.traderStatus(trader.id);
    const pre: string[] = [];
    if (!ts.followed) pre.push('trader is not followed');
    if (ts.blacklisted) pre.push('trader is blacklisted');
    if (ts.followed && !ts.copyEnabled) pre.push('copying is disabled for this trader');
    if (!s.verified) pre.push('trade is not a verified Invo trade');
    if (copies.some(p => p.mode === mode)) return this.finish(s.id, 'ignored', 'duplicate open: source position already copied');
    if (mode === 'live' && !st.trading.liveConfirmed) pre.push('live trading not confirmed in settings');
    if (pre.length) return this.reject(s, pre, {}, ts.followed);
    const pf = await this.portfolioCheck(s, trader.id, sourcePositionId);
    if (pf.result === 'retry') return this.defer(s.id, pf.reason, 15);
    if (pf.result === 'skip') return this.finish(s.id, 'ignored', pf.reason);

    const tState = await this.ctx.state.getTradingState();
    let ctxData;
    try {
      ctxData = await this.entryContext(mode, s.coin!);
      await this.ctx.state.markSync('hyperliquid', true);
    } catch (e) {
      await this.ctx.state.markSync('hyperliquid', false, errMsg(e));
      return this.reject(s, [`exchange unavailable: ${errMsg(e)}`]);
    }
    const { asset, mids, account } = ctxData;
    const mid = mids[s.coin!] ?? null;
    if (!asset || !mid) return this.reject(s, [`${s.coin} is not tradable on Hyperliquid (no metadata or price)`]);

    const p = { ...st.trading, ...ts.override };
    const exPos = account.positions.find(x => x.coin === s.coin) ?? null;
    const lev = resolveLeverage(
      { leverageMode: st.trading.leverageMode, fixedLeverage: st.trading.fixedLeverage, maxLeverage: p.maxLeverage, leverageOverCapPolicy: st.trading.leverageOverCapPolicy, leverageMismatchPolicy: st.trading.leverageMismatchPolicy, marginMode: st.trading.marginMode,
        coinLeverageCapPct: st.trading.coinLeverageCapPct, coinLeverageCapPolicy: st.trading.coinLeverageCapPolicy },
      s.source_leverage, asset, exPos ? { leverage: exPos.leverage, leverageType: exPos.leverageType } : null,
      s.direction === 'long' || s.direction === 'short' ? s.direction : undefined);
    if (!lev.ok) return this.reject(s, [lev.reason]);

    const sizingParams: SizingParams = {
      mode: p.sizingMode, fixedUsd: p.fixedUsd, pctAccount: p.pctAccount, multiplier: p.multiplier, proportionalPct: p.proportionalPct,
      tiers: {
        openPositions: st.trading.tierOpenPositions, winRatePct: st.trading.tierWinRatePct, highPct: st.trading.tierHighPct,
        lowPct: st.trading.tierLowPct, busyPct: st.trading.tierBusyPct, busyLowPct: st.trading.tierBusyLowPct,
        base: st.trading.tierBase, busyBase: st.trading.tierBusyBase,
      },
      maxPositionUsd: p.maxPositionUsd, sizeOverCapPolicy: st.trading.sizeOverCapPolicy, minTradeUsd: st.execution.minTradeUsd,
    };
    const srcEquity = n(s.raw?.update?.portfolio?.equity) ?? n(s.raw?.update?.portfolio?.balance);
    const book = computeExposure(await activePositions(this.ctx.db, mode), mids);
    const tier = p.sizingMode === 'tiered' ? await this.tierContext(account, book.openCount, trader.id) : undefined;
    let sizing = sizeNewPosition(sizingParams, { size: s.source_size, sizeBefore: null, equity: srcEquity }, account.equity, mid, asset.szDecimals, s.source_entry_price, tier);
    if (!sizing.ok) return this.reject(s, [sizing.reason], { sizing: { steps: sizing.steps } });
    const limits = await this.traderLimits(st, p, trader.id);
    if (st.risk.traderLimitPolicy === 'cap') {
      const fit = fitWithinTraderLimit(sizing.size, sizing.refPrice, book.byTrader[trader.id] ?? 0, limits.usd, asset.szDecimals, st.execution.minTradeUsd);
      if (!fit.ok) return this.reject(s, [fit.reason], { sizing: { steps: [...sizing.steps, fit.step] } });
      if (fit.changed) {
        sizing = {
          ...sizing, size: fit.size, notional: fit.notional, steps: [...sizing.steps, fit.step], deviations: [...sizing.deviations, fit.deviation],
          sizeRatio: s.source_size && s.source_size > 0 ? fit.size / s.source_size : null,
        };
      }
    }

    const risk = await this.riskFor(s, st, mode, 'open', sizing.notional, lev.leverage, account, mids, trader.id, limits, {
      allowedAssets: p.allowedAssets, blockedAssets: p.blockedAssets,
    }, tState.state);
    const deviations = [...sizing.deviations, ...lev.deviations];
    if (!risk.passed) {
      return this.reject(s, risk.failed.map(f => f.message), { sizing: { steps: sizing.steps, size: sizing.size, notional: sizing.notional }, riskChecks: risk.checks, deviations },
        !risk.failed.every(f => f.rule === 'trading_state'));
    }

    await this.decide(s.id, { decision: 'accept', reasons: ['all checks passed'], sizing: { steps: sizing.steps, size: sizing.size, notional: sizing.notional, leverage: lev.leverage }, riskChecks: risk.checks, deviations });
    await this.ctx.db.query(`UPDATE signals SET status='accepted' WHERE id=$1`, [s.id]);

    // Create the copy row first (unique per source position+mode) — the durable anchor for its orders.
    let positionId: string;
    try {
      positionId = (await this.ctx.db.query(
        `INSERT INTO positions(mode, source_position_id, trader_id, coin, direction, status, size, leverage, source_size_at_open, size_ratio, sizing_mode)
         VALUES ($1,$2,$3,$4,$5,'opening',0,$6,$7,$8,$9) RETURNING id`,
        [mode, sourcePositionId, trader.id, s.coin, s.direction, lev.leverage, s.source_size, sizing.sizeRatio, p.sizingMode])).rows[0].id;
    } catch (e: any) {
      if (e?.code === '23505') return this.finish(s.id, 'ignored', 'duplicate open: copy already exists');
      throw e;
    }

    if (lev.needsUpdate) {
      try {
        await exchangeFor(this.ctx, mode).setLeverage(s.coin!, lev.leverage, lev.isolated);
      } catch (e) {
        await this.ctx.db.query(`UPDATE positions SET status='failed', closed_at=now(), close_reason='leverage update failed' WHERE id=$1`, [positionId]);
        await this.recordExecution(s, positionId, mode, 'open', 'failed', sizing.size, null, `leverage update failed: ${errMsg(e)}`);
        await this.ctx.events.notify('execution_failed', `Failed to set ${lev.leverage}x on ${s.coin}: ${errMsg(e)}`);
        return this.finish(s.id, 'failed', `leverage update failed: ${errMsg(e)}`);
      }
    }

    const qtyBefore = exPos ? fmtNum(exPos.szi) : '0';
    const started = Date.now();
    const deadline = s.signal_time ? new Date(s.signal_time.getTime() + st.risk.maxSignalAgeSec * 1000) : null;
    const out = await this.executor.execute({
      mode, positionId, signalId: s.id, purpose: 'open', coin: s.coin!, isBuy: s.direction === 'long', size: sizing.size,
      reduceOnly: false, leverage: lev.leverage, sourcePrice: s.source_entry_price, retryDeadline: deadline,
    });
    return this.afterEntry(s, positionId, mode, 'open', out, sizing.size, { qtyBefore, assetIndex: asset.index, leverage: lev.leverage, isolated: lev.isolated, started, note: loweredNote(lev.lowered) });
  }

  private async afterEntry(s: SignalRow, positionId: string, mode: TradingMode, action: 'open' | 'increase', out: ExecutionOutcome, intended: number,
    meta: { qtyBefore: string; assetIndex: number; leverage: number; isolated: boolean; started: number; note?: string }) {
    if (out.status === 'unknown') {
      await this.ctx.db.query(`UPDATE positions SET status='needs_review' WHERE id=$1 AND status='opening'`, [positionId]);
      await this.recordExecution(s, positionId, mode, action, 'unknown', intended, out, out.errors.join('; '));
      await this.pauseEntries(`order status unknown for ${s.coin} ${action} (signal ${s.id})`);
      return this.finish(s.id, 'needs_review', 'order status unknown — entries paused until resolved');
    }
    if (out.filled <= 0) {
      if (action === 'open') await this.ctx.db.query(`UPDATE positions SET status='failed', closed_at=now(), close_reason='entry not filled' WHERE id=$1 AND size=0`, [positionId]);
      await this.recordExecution(s, positionId, mode, action, 'failed', intended, out, out.errors.join('; '));
      await this.ctx.events.notify('execution_failed', `${action} ${s.direction} ${s.coin} not filled: ${out.errors.join('; ') || 'no fill'}`);
      await this.bumpApiFailures(out.errors);
      return this.finish(s.id, 'failed', `not filled: ${out.errors.join('; ') || 'no liquidity within slippage'}`);
    }
    await this.ctx.state.set('consecutive_api_failures', 0);
    const partial = out.status === 'partial';
    await this.recordExecution(s, positionId, mode, action, partial ? 'partial' : 'filled', intended, out, partial ? `partial fill ${out.filled}/${intended}` : null);
    {
      let qtyAfter = '0';
      try {
        const acct = await exchangeFor(this.ctx, mode).getAccount();
        qtyAfter = fmtNum(acct.positions.find(x => x.coin === s.coin)?.szi ?? 0);
      } catch { /* informational only */ }
      const subs = await this.invoSubmissions(out.orderIds, meta.started);
      if (action === 'open') {
        await recordOpenOnInvo(this.ctx, positionId, {
          assetIndex: meta.assetIndex, leverage: meta.leverage, isolated: meta.isolated, qtyBefore: meta.qtyBefore, qtyAfter, ...subs[0],
        }, s.id);
      } else {
        await recordUpdateOnInvo(this.ctx, positionId, { signalId: s.id, updateId: s.source_update_id, baseShortId: s.source_base_short_id },
          { kind: 'increase', assetIndex: meta.assetIndex, qtyBefore: meta.qtyBefore, qtyAfter, leverage: meta.leverage, submissions: subs });
      }
    }
    await this.ctx.events.notify('trade_copied',
      `✅ Copied ${await this.nameOf(s.invo_user_id)}: ${action} ${(s.direction ?? '').toUpperCase()} ${s.coin} ${out.filled} @ ${out.avgPx?.toPrecision(6)} (${mode})${meta.note ?? ''}${partial ? ' — PARTIAL fill' : ''}`);
    return this.finish(s.id, partial ? 'partially_executed' : 'executed', partial ? `partial fill ${out.filled}/${intended}` : null);
  }

  private async handleIncrease(s: SignalRow, st: AllSettings, trader: { id: string }, copies: PositionRow[], sizeBefore: number | null) {
    const pos = copies.find(p => p.status === 'open');
    if (!pos) return this.finish(s.id, 'ignored', copies.length ? 'copy needs review; increase not applied' : 'no copied position — increases never open new positions');
    const ts = await this.traderStatus(trader.id);
    const p = { ...st.trading, ...ts.override };
    if (!p.copyIncreases) return this.reject(s, ['copying position increases is disabled']);
    if (!ts.followed || !ts.copyEnabled || ts.blacklisted) return this.reject(s, ['trader no longer followed/enabled: increases not copied (existing position still managed)']);
    if (pos.management === 'manual_review') return this.finish(s.id, 'needs_review', 'position under manual review');

    const tState = await this.ctx.state.getTradingState();
    const { asset, mids, account } = await this.entryContext(pos.mode, pos.coin);
    const mid = mids[pos.coin];
    if (!asset || !mid) return this.reject(s, [`${pos.coin} not tradable`]);
    let adj = sizeAdjustment('increase', { size: pos.size, sizeRatio: pos.size_ratio }, { size: s.source_size, sizeBefore, equity: null }, mid, asset.szDecimals, st.execution.minTradeUsd);
    if (!adj.ok) return this.reject(s, [adj.reason], { sizing: { steps: adj.steps } });
    if ((pos.size + adj.size) * mid > p.maxPositionUsd) {
      return this.reject(s, [`increase would take position to $${((pos.size + adj.size) * mid).toFixed(2)} above max position $${p.maxPositionUsd}`], { sizing: { steps: adj.steps } });
    }
    const deviations: string[] = [];
    const limits = await this.traderLimits(st, p, trader.id);
    if (st.risk.traderLimitPolicy === 'cap') {
      const used = computeExposure(await activePositions(this.ctx.db, pos.mode), mids).byTrader[trader.id] ?? 0;
      const fit = fitWithinTraderLimit(adj.size, mid, used, limits.usd, asset.szDecimals, st.execution.minTradeUsd);
      if (!fit.ok) return this.reject(s, [fit.reason], { sizing: { steps: [...adj.steps, fit.step] } });
      if (fit.changed) {
        adj = { ...adj, size: fit.size, notional: fit.notional, steps: [...adj.steps, fit.step] };
        deviations.push(fit.deviation);
      }
    }
    const leverage = pos.leverage ?? 1;
    const risk = await this.riskFor(s, st, pos.mode, 'increase', adj.notional, leverage, account, mids, trader.id, limits,
      { allowedAssets: p.allowedAssets, blockedAssets: p.blockedAssets }, tState.state, pos.id);
    if (!risk.passed) return this.reject(s, risk.failed.map(f => f.message), { sizing: { steps: adj.steps }, riskChecks: risk.checks }, !risk.failed.every(f => f.rule === 'trading_state'));
    await this.decide(s.id, { decision: 'accept', reasons: ['increase'], sizing: { steps: adj.steps, size: adj.size, notional: adj.notional }, riskChecks: risk.checks, deviations });
    const deadline = s.signal_time ? new Date(s.signal_time.getTime() + st.risk.maxSignalAgeSec * 1000) : null;
    const started = Date.now();
    const out = await this.executor.execute({
      mode: pos.mode, positionId: pos.id, signalId: s.id, purpose: 'increase', coin: pos.coin, isBuy: pos.direction === 'long',
      size: adj.size, reduceOnly: false, leverage, sourcePrice: null, retryDeadline: deadline,
    });
    const qtyBefore = fmtNum(account.positions.find(x => x.coin === pos.coin)?.szi ?? 0);
    return this.afterEntry(s, pos.id, pos.mode, 'increase', out, adj.size, { qtyBefore, assetIndex: asset.index, leverage, isolated: true, started });
  }

  // ───────────────────────────── exits ─────────────────────────────

  private async exitBlocked(pos: PositionRow): Promise<string | null> {
    const tState = await this.ctx.state.getTradingState();
    const st = await this.ctx.settings.getAll();
    if (tState.state === 'emergency_stop' && st.risk.emergencyBehavior === 'halt_only') return 'emergency stop (halt_only): automatic exits suspended — manage manually';
    if (pos.management === 'manual_review') return 'position is set to manual review';
    if (pos.status === 'needs_review') return 'position needs review (unresolved order or mismatch)';
    return null;
  }

  private async handleReduce(s: SignalRow, st: AllSettings, copies: PositionRow[], sizeBefore: number | null) {
    if (!copies.length) return this.finish(s.id, 'ignored', 'no copied position to reduce');
    const ov = (await this.traderStatus(copies[0].trader_id)).override;
    if ((ov.copyReductions ?? st.trading.copyReductions) === false) return this.reject(s, ['copying partial reductions is disabled (position kept until source closes)']);
    const results: string[] = [];
    let worst: SignalStatus = 'executed';
    for (const pos of copies) {
      const blocked = await this.exitBlocked(pos);
      if (blocked) { results.push(blocked); worst = 'needs_review'; await this.ctx.events.notify('execution_failed', `Reduce on ${pos.coin} not executed: ${blocked}`); continue; }
      const ex = exchangeFor(this.ctx, pos.mode);
      const asset = await ex.getAsset(pos.coin);
      const mid = (await ex.getMids())[pos.coin];
      const adj = sizeAdjustment('reduce', { size: pos.size, sizeRatio: pos.size_ratio }, { size: s.source_size, sizeBefore, equity: null }, mid, asset.szDecimals, st.execution.minTradeUsd);
      if (!adj.ok) { results.push(adj.reason); if (worst === 'executed') worst = 'rejected'; continue; }
      await this.decide(s.id, { decision: 'accept', reasons: ['reduce'], sizing: { steps: adj.steps, size: adj.size } });
      const r = await this.exit(s, pos, adj.size, 'reduce');
      results.push(r.message);
      if (r.status !== 'executed') worst = r.status;
    }
    if (worst === 'rejected') await this.decide(s.id, { decision: 'reject', reasons: results });
    return this.finish(s.id, worst, results.join('; ') || null);
  }

  private async handleClose(s: SignalRow, _st: AllSettings, copies: PositionRow[]) {
    if (!copies.length) return this.finish(s.id, 'ignored', 'no copied position for this source trade');
    await this.decide(s.id, { decision: 'accept', reasons: ['source closed — mirroring exit'] });
    const results: string[] = [];
    let worst: SignalStatus = 'executed';
    for (const pos of copies) {
      const blocked = await this.exitBlocked(pos);
      if (blocked) {
        results.push(blocked); worst = 'needs_review';
        await this.ctx.events.notify('execution_failed', `Source closed ${pos.coin} but copy not closed automatically: ${blocked}`);
        continue;
      }
      const r = await this.exit(s, pos, 'all', 'close');
      results.push(r.message);
      if (r.status !== 'executed') worst = r.status;
    }
    return this.finish(s.id, worst, results.join('; ') || null);
  }

  /** Shared reduce/close path with safe-close guarantees (see closeOrReduce). */
  async exit(s: SignalRow | null, pos: PositionRow, size: number | 'all', purpose: 'reduce' | 'close' | 'manual_close' | 'emergency_close'): Promise<{ status: SignalStatus; message: string }> {
    const ex = exchangeFor(this.ctx, pos.mode);
    let qtyBefore = '0';
    try { qtyBefore = fmtNum((await ex.getAccount()).positions.find(x => x.coin === pos.coin)?.szi ?? 0); } catch { /* informational */ }
    const r = await closeOrReduce(this.ctx, pos, size, purpose, s?.id ?? null);
    if (!r.ok) {
      if (r.externallyClosed) {
        await markClosedExternally(this.ctx.db, pos, r.reason);
        await this.ctx.events.system('position_closed_externally', 'warn', `${pos.coin} copy ${pos.id} closed outside the app: ${r.reason}`);
        await this.ctx.events.notify('position_closed', `${pos.coin} copy was already closed on the exchange (liquidation or manual). Marked closed.`);
        if (s) await this.recordExecution(s, pos.id, pos.mode, purpose, 'skipped', pos.size, null, r.reason);
        return { status: 'executed', message: r.reason };
      }
      if (r.halt) {
        await this.ctx.db.query(`UPDATE positions SET status='needs_review' WHERE id=$1`, [pos.id]);
        await this.pauseEntries(`unsafe close refused for ${pos.coin}: ${r.reason}`);
        await this.ctx.events.notify('execution_failed', `CLOSE REFUSED ${pos.coin}: ${r.reason}. Entries paused — check Hyperliquid manually.`);
      }
      if (s) await this.recordExecution(s, pos.id, pos.mode, purpose, 'failed', typeof size === 'number' ? size : pos.size, null, r.reason);
      return { status: r.halt ? 'needs_review' : 'failed', message: r.reason };
    }
    const out = r.outcome;
    const after = mapPosition((await this.ctx.db.query('SELECT * FROM positions WHERE id=$1', [pos.id])).rows[0]);
    if (s) await this.recordExecution(s, pos.id, pos.mode, purpose, out.status === 'filled' ? 'filled' : out.status === 'partial' ? 'partial' : out.status === 'unknown' ? 'unknown' : 'failed',
      out.requested, out, out.errors.join('; ') || null);
    if (out.status === 'unknown') {
      await this.pauseEntries(`close order status unknown for ${pos.coin}`);
      return { status: 'needs_review', message: 'close order status unknown — entries paused' };
    }
    if (out.filled > 0) {
      const asset = await ex.getAsset(pos.coin);
      let qtyAfter = '0';
      try { qtyAfter = fmtNum((await ex.getAccount()).positions.find(x => x.coin === pos.coin)?.szi ?? 0); } catch { /* */ }
      const subs = await this.invoSubmissions(out.orderIds, Date.now());
      if (after.status !== 'closed') {
        // still open with a smaller size: report the reduction (linked to the trader's update when it followed one)
        await recordUpdateOnInvo(this.ctx, pos.id, purpose === 'reduce' && s ? { signalId: s.id, updateId: s.source_update_id, baseShortId: s.source_base_short_id } : null,
          { kind: 'reduce', assetIndex: asset.index, qtyBefore, qtyAfter, leverage: null, submissions: subs });
      } else {
        await recordCloseOnInvo(this.ctx, pos.id, { assetIndex: asset.index, qtyBefore, qtyAfter, ...subs[0] }, s?.id ?? null);
        const ret = await positionReturn(this.ctx.db, pos.id);
        const result = (ret && describeReturn(ret, after.leverage ?? pos.leverage)) ?? `realised P&L $${(after.realized_pnl - after.fees).toFixed(2)} net`;
        await this.ctx.events.notify('position_closed',
          `🏁 Closed your copy of ${await this.nameOf(null, pos.trader_id)}: ${pos.direction.toUpperCase()} ${pos.coin} (${({ close: 'trader closed', reduce: 'trader reduced', manual_close: 'closed by you', emergency_close: 'emergency stop' } as Record<string, string>)[purpose] ?? purpose}) @ ${out.avgPx?.toPrecision(6)} — ${result}`);
      }
    }
    if (out.status !== 'filled') {
      const msg = out.filled > 0 ? `partial ${purpose}: ${out.filled}/${out.requested}` : `${purpose} not filled: ${out.errors.join('; ')}`;
      await this.ctx.events.notify('execution_failed', `${pos.coin} ${msg} — will retry via reconciliation; check position`);
      if (purpose === 'close' || purpose === 'emergency_close') {
        // a failed close must not be forgotten: the position is flagged and surfaced
        await this.ctx.db.query(`UPDATE positions SET status='needs_review' WHERE id=$1 AND status='open'`, [pos.id]);
      }
      return { status: out.filled > 0 ? 'partially_executed' : 'failed', message: msg };
    }
    return { status: 'executed', message: `${purpose} filled ${out.filled} @ ${out.avgPx}` };
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /** The HL orders of one execution that filled, as Invo records them (hlOrder, nonceMs, hlResponse); at least the first order. */
  private async invoSubmissions(orderIds: string[], fallbackNonceMs: number): Promise<{ request: unknown; response: unknown; nonceMs: number }[]> {
    if (!orderIds.length) return [{ request: null, response: null, nonceMs: fallbackNonceMs }];
    const rows = (await this.ctx.db.query(
      `SELECT id, hl_action, hl_nonce, response, submitted_at, status FROM orders WHERE id = ANY($1::uuid[])`, [orderIds])).rows;
    const byId = new Map(rows.map(r => [r.id, r]));
    const ordered = orderIds.map(id => byId.get(id)).filter(Boolean) as any[];
    const filled = ordered.filter(r => r.status === 'filled' || r.status === 'partially_filled');
    return (filled.length ? filled : ordered.slice(0, 1)).map(r => ({
      // hlOrder is the exact action sent (null for paper orders → nothing is reported);
      // hlResponse only when we hold HL's own order reply (not a later status lookup)
      request: r.hl_action ?? null,
      response: r.response && typeof r.response === 'object' && 'response' in r.response ? r.response : null,
      nonceMs: r.hl_nonce != null ? Number(r.hl_nonce) : r.submitted_at ? new Date(r.submitted_at).getTime() : fallbackNonceMs,
    }));
  }

  /**
   * Facts for tiered sizing: account value and the value of the open positions on the exchange (free
   * cash = the difference), copies open now (counted as for max simultaneous positions) and the
   * trader's Invo win rate as shown on the trader page. A trader with no closed trades on Invo has no
   * win rate (counts as below the threshold).
   */
  private async tierContext(account: AccountState, openPositions: number, traderId: string) {
    return { equity: account.equity, openValue: account.totalNotional, openPositions, winRate: await this.traderWinRate(traderId) };
  }

  /** The trader's Invo win rate (%) as the trader page shows it; null when unknown (no closed trades). */
  private async traderWinRate(traderId: string): Promise<number | null> {
    const stats = (await this.ctx.db.query(`SELECT stats FROM traders WHERE id=$1`, [traderId])).rows[0]?.stats ?? {};
    const closed = n(stats.closedPositions);
    const rate = n(stats.winRate);
    return rate !== null && (closed === null || closed > 0) ? rate : null;
  }

  /** The trader's dollar and open-copy limits (their own, the win-rate option, or the defaults). */
  private async traderLimits(st: AllSettings, o: { maxExposureUsd?: number; maxOpenCopies?: number }, traderId: string): Promise<TraderLimits> {
    const needsWinRate = st.risk.traderLimitByWinRate && o.maxExposureUsd === undefined;
    return resolveTraderLimits(st.risk, o, needsWinRate ? await this.traderWinRate(traderId) : null);
  }

  private async riskFor(s: SignalRow, st: AllSettings, mode: TradingMode, kind: 'open' | 'increase', notional: number, leverage: number,
    account: AccountState, mids: Record<string, number>, traderId: string, limits: TraderLimits,
    assets: { allowedAssets: string[]; blockedAssets: string[] }, tradingState: import('../state/store.js').TradingStateName, ownPositionId?: string) {
    const positions = await activePositions(this.ctx.db, mode);
    const exp = computeExposure(positions, mids);
    const coinCopies = positions.filter(p => p.coin === s.coin && p.id !== ownPositionId);
    const opposite = coinCopies.some(p => p.direction !== s.direction);
    const exPos = account.positions.find(x => x.coin === s.coin);
    const expectedSigned = positions.filter(p => p.coin === s.coin).reduce((a, p) => a + (p.direction === 'long' ? 1 : -1) * p.size, 0);
    const unmanaged = !!exPos && (Math.sign(exPos.szi) !== (s.direction === 'long' ? 1 : -1) || Math.abs(exPos.szi) > Math.abs(expectedSigned) * 1.0001 + 1e-9);
    const resetAt = (await this.ctx.state.get<string>(`drawdown_reset_${mode}`)) ?? null;
    const reconcile = await this.ctx.state.get<{ blocked: boolean; mode: string }>('reconcile_status');
    const signalAge = s.signal_time ? (this.ctx.now().getTime() - new Date(s.signal_time).getTime()) / 1000 : null;
    const asset = await exchangeFor(this.ctx, mode).getAsset(s.coin!).catch(() => null);
    return evaluateEntryRisk({
      maxDailyLossUsd: st.risk.maxDailyLossUsd, maxDrawdownPct: st.risk.maxDrawdownPct, maxTotalExposureUsd: st.risk.maxTotalExposureUsd,
      maxExposurePerAssetUsd: st.risk.maxExposurePerAssetUsd, maxExposurePerTraderUsd: st.risk.maxExposurePerTraderUsd,
      maxOpenPositions: st.trading.maxOpenPositions, maxSignalAgeSec: st.risk.maxSignalAgeSec, minFreeMarginUsd: st.risk.minFreeMarginUsd,
      apiFailurePauseThreshold: st.risk.apiFailurePauseThreshold, allowedAssets: assets.allowedAssets, blockedAssets: assets.blockedAssets,
    }, {
      tradingState, kind, coin: s.coin!, direction: s.direction!, orderNotional: notional, leverage, signalAgeSec: signalAge,
      dailyPnl: await dailyPnl(this.ctx.db, mode, positions, mids, this.ctx.now()), equity: account.equity,
      peakEquity: await peakEquity(this.ctx.db, mode, resetAt), available: account.available, totalExposure: exp.total,
      assetExposure: exp.byCoin[s.coin!] ?? 0, traderExposure: exp.byTrader[traderId] ?? 0, traderExposureLimit: limits.usd,
      traderLimitNote: limits.usdWhy, traderOpenCopies: exp.byTraderCount[traderId] ?? 0, traderOpenCopiesLimit: limits.openCopies,
      openPositions: exp.openCount, consecutiveApiFailures: (await this.ctx.state.get<number>('consecutive_api_failures')) ?? 0,
      oppositeCopyOpen: opposite, unmanagedExchangePosition: unmanaged, assetKnown: !!asset, assetDelisted: !!asset?.isDelisted,
      reconcileBlocked: !!reconcile?.blocked && reconcile.mode === mode,
    });
  }

  async pauseEntries(reason: string) {
    const cur = await this.ctx.state.getTradingState();
    if (cur.state === 'running') {
      await this.ctx.state.setTradingState('paused_entries', reason, 'worker', true);
      await this.ctx.events.system('auto_pause', 'error', `New entries paused automatically: ${reason}`);
    }
  }

  private async bumpApiFailures(errors: string[]) {
    if (!errors.some(e => /timeout|network|HTTP 5|ECONN|fetch failed|unknown/i.test(e))) return;
    const st = await this.ctx.settings.getAll();
    const v = ((await this.ctx.state.get<number>('consecutive_api_failures')) ?? 0) + 1;
    await this.ctx.state.set('consecutive_api_failures', v);
    if (v >= st.risk.apiFailurePauseThreshold) {
      await this.pauseEntries(`${v} consecutive exchange failures`);
      await this.ctx.events.notify('api_failure', `${v} consecutive exchange failures — new entries paused`);
    }
  }

  async recordExecution(s: SignalRow, positionId: string | null, mode: TradingMode, action: string, outcome: 'filled' | 'partial' | 'failed' | 'rejected' | 'unknown' | 'skipped',
    intended: number | null, out: ExecutionOutcome | null, notes: string | null) {
    const ref = action === 'close' || action === 'reduce' ? (s.source_closing_price ?? null) : s.source_entry_price;
    const isBuy = (await this.ctx.db.query('SELECT direction FROM positions WHERE id=$1', [positionId])).rows[0]?.direction === 'long'
      ? !(action === 'close' || action === 'reduce') : (action === 'close' || action === 'reduce');
    const avg = out?.avgPx ?? null;
    const slip = ref && avg ? ((isBuy ? avg - ref : ref - avg) / ref) * 10_000 : null;
    const latency = s.signal_time && out?.filled ? Date.now() - new Date(s.signal_time).getTime() : null;
    const pnlRow = positionId ? (await this.ctx.db.query(
      `SELECT COALESCE(SUM(realized_pnl),0) AS p FROM position_updates WHERE position_id=$1 AND signal_id=$2`, [positionId, s.id])).rows[0] : null;
    await this.ctx.db.query(
      `INSERT INTO executions(signal_id, position_id, mode, action, outcome, intended_size, executed_size, reference_price, avg_price, slippage_bps, fees, realized_pnl, latency_ms, notes, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now())`,
      [s.id, positionId, mode, action, outcome, intended, out?.filled ?? 0, ref, avg, slip === null ? null : Number(slip.toFixed(2)), out?.fees ?? 0,
        pnlRow ? n(pnlRow.p) : null, latency, notes]);
  }
}

export type { SignalRow };
export const _test = { mapSignal };
export async function getSignal(db: pg.Pool, id: number): Promise<SignalRow | null> {
  const r = (await db.query('SELECT * FROM signals WHERE id=$1', [id])).rows[0];
  return r ? mapSignal(r) : null;
}

const fmtPx = (x: number | null) => x === null ? '?' : new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 }).format(x);

/** Human-readable Telegram line for a trader's own activity (independent of what we copied). */
export function sourceSignalMessage(
  event: 'open' | 'increase' | 'reduce' | 'close',
  s: Pick<SignalRow, 'coin' | 'direction' | 'source_leverage' | 'source_entry_price' | 'source_closing_price' | 'source_size'>,
  trader: string, sizeBefore: number | null,
): string {
  const side = `${(s.direction ?? '').toUpperCase()} ${s.coin}`;
  const lev = s.source_leverage ? ` ${fmtNum(s.source_leverage, 1)}x` : '';
  const sizes = sizeBefore !== null && s.source_size !== null ? ` (size ${fmtNum(sizeBefore, 6)} → ${fmtNum(s.source_size, 6)})` : '';
  switch (event) {
    case 'open': return `🟢 NEW TRADE: ${trader} opened ${side}${lev} @ ${fmtPx(s.source_entry_price)}`;
    case 'increase': return `➕ ${trader} added to ${side}${lev}${sizes}`;
    case 'reduce': return `➖ ${trader} reduced ${side}${sizes}`;
    case 'close': return `🔴 CLOSED: ${trader} closed ${side}${s.source_closing_price !== null ? ` @ ${fmtPx(s.source_closing_price)}` : ''}${s.source_entry_price !== null ? ` (entry ${fmtPx(s.source_entry_price)})` : ''}`;
  }
}
