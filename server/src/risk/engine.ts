import type { TradingStateName } from '../state/store.js';

export interface RiskCheck { rule: string; passed: boolean; value?: number | string | null; limit?: number | string | null; message: string }

export interface RiskLimits {
  maxDailyLossUsd: number | null;
  maxDrawdownPct: number | null;
  maxTotalExposureUsd: number;
  maxExposurePerAssetUsd: number;
  maxExposurePerTraderUsd: number;
  maxOpenPositions: number;
  maxSignalAgeSec: number;
  minFreeMarginUsd: number;
  apiFailurePauseThreshold: number;
  allowedAssets: string[];
  blockedAssets: string[];
}

export interface RiskContext {
  tradingState: TradingStateName;
  kind: 'open' | 'increase';
  coin: string;
  direction: 'long' | 'short';
  orderNotional: number;
  leverage: number;
  signalAgeSec: number | null;
  /** today's realised P&L of copied positions + current unrealised (negative = loss) */
  dailyPnl: number;
  equity: number;
  peakEquity: number | null;
  available: number;
  totalExposure: number;
  assetExposure: number;
  traderExposure: number;
  traderExposureLimit: number | null;
  /** why the trader's dollar limit, shown in the message (win-rate limits) */
  traderLimitNote?: string | null;
  openPositions: number;
  /** the trader's copies open now, and the most allowed at once (null/undefined = no limit) */
  traderOpenCopies?: number;
  traderOpenCopiesLimit?: number | null;
  consecutiveApiFailures: number;
  /** another copied position on this coin in the opposite direction */
  oppositeCopyOpen: boolean;
  /** exchange holds a position on this coin that is not attributed to any copy (or opposite sign) */
  unmanagedExchangePosition: boolean;
  assetKnown: boolean;
  assetDelisted: boolean;
  reconcileBlocked: boolean;
}

/**
 * Entry/increase risk evaluation. Pure. Exits (reduce/close) never go through this —
 * risk limits restrict new exposure only; they must never prevent closing.
 */
export function evaluateEntryRisk(l: RiskLimits, c: RiskContext): { passed: boolean; checks: RiskCheck[]; failed: RiskCheck[] } {
  const checks: RiskCheck[] = [];
  const add = (rule: string, passed: boolean, message: string, value?: number | string | null, limit?: number | string | null) =>
    checks.push({ rule, passed, message, value, limit });

  add('trading_state', c.tradingState === 'running', c.tradingState === 'running' ? 'trading running' : `new entries disabled (${c.tradingState})`, c.tradingState, 'running');
  add('reconciliation', !c.reconcileBlocked, c.reconcileBlocked ? 'exchange state not reconciled — entries blocked' : 'reconciled');
  add('asset_known', c.assetKnown && !c.assetDelisted, !c.assetKnown ? `${c.coin} is not listed on Hyperliquid` : c.assetDelisted ? `${c.coin} is delisted` : 'asset listed', c.coin);
  const allowed = l.allowedAssets.length === 0 || l.allowedAssets.includes(c.coin);
  add('asset_allowed', allowed, allowed ? 'asset allowed' : `${c.coin} not in allowed assets`, c.coin);
  const blocked = l.blockedAssets.includes(c.coin);
  add('asset_not_blocked', !blocked, blocked ? `${c.coin} is blocked` : 'asset not blocked', c.coin);

  if (c.signalAgeSec === null) add('signal_fresh', false, 'signal timestamp unknown — cannot verify freshness', null, l.maxSignalAgeSec);
  else add('signal_fresh', c.signalAgeSec <= l.maxSignalAgeSec, c.signalAgeSec <= l.maxSignalAgeSec ? 'signal fresh' : `signal is ${Math.round(c.signalAgeSec)}s old (max ${l.maxSignalAgeSec}s)`, Math.round(c.signalAgeSec), l.maxSignalAgeSec);

  if (l.maxDailyLossUsd !== null) {
    const ok = c.dailyPnl > -l.maxDailyLossUsd;
    add('daily_loss', ok, ok ? 'within daily loss limit' : `daily loss $${(-c.dailyPnl).toFixed(2)} reached limit $${l.maxDailyLossUsd}`, c.dailyPnl, -l.maxDailyLossUsd);
  }
  if (l.maxDrawdownPct !== null && c.peakEquity && c.peakEquity > 0) {
    const dd = ((c.peakEquity - c.equity) / c.peakEquity) * 100;
    const ok = dd < l.maxDrawdownPct;
    add('max_drawdown', ok, ok ? 'within drawdown limit' : `drawdown ${dd.toFixed(1)}% reached limit ${l.maxDrawdownPct}%`, Number(dd.toFixed(2)), l.maxDrawdownPct);
  }
  if (c.kind === 'open') {
    const ok = c.openPositions < l.maxOpenPositions;
    add('max_open_positions', ok, ok ? 'below max open positions' : `already ${c.openPositions} open positions (max ${l.maxOpenPositions})`, c.openPositions, l.maxOpenPositions);
  }
  if (c.kind === 'open' && c.traderOpenCopiesLimit != null) {
    const n = c.traderOpenCopies ?? 0;
    const ok = n < c.traderOpenCopiesLimit;
    add('max_trader_open_copies', ok, ok ? 'below this trader\'s open-copy limit' : `this trader already has ${n} open ${n === 1 ? 'copy' : 'copies'} (max ${c.traderOpenCopiesLimit})`, n, c.traderOpenCopiesLimit);
  }
  const tot = c.totalExposure + c.orderNotional;
  add('max_total_exposure', tot <= l.maxTotalExposureUsd, tot <= l.maxTotalExposureUsd ? 'within total exposure' : `total exposure would be $${tot.toFixed(2)} (max $${l.maxTotalExposureUsd})`, Number(tot.toFixed(2)), l.maxTotalExposureUsd);
  const asset = c.assetExposure + c.orderNotional;
  add('max_asset_exposure', asset <= l.maxExposurePerAssetUsd, asset <= l.maxExposurePerAssetUsd ? 'within asset exposure' : `${c.coin} exposure would be $${asset.toFixed(2)} (max $${l.maxExposurePerAssetUsd})`, Number(asset.toFixed(2)), l.maxExposurePerAssetUsd);
  const tLimit = c.traderExposureLimit ?? l.maxExposurePerTraderUsd;
  const tr = c.traderExposure + c.orderNotional;
  add('max_trader_exposure', tr <= tLimit, tr <= tLimit ? 'within trader allocation' : `trader exposure would be $${tr.toFixed(2)} (max $${tLimit}${c.traderLimitNote ? `, ${c.traderLimitNote}` : ''})`, Number(tr.toFixed(2)), tLimit);
  const margin = c.orderNotional / Math.max(1, c.leverage);
  const marginOk = margin + l.minFreeMarginUsd <= c.available;
  add('sufficient_margin', marginOk, marginOk ? 'sufficient margin' : `needs $${margin.toFixed(2)} margin (+$${l.minFreeMarginUsd} reserve), available $${c.available.toFixed(2)}`, Number(margin.toFixed(2)), Number(c.available.toFixed(2)));
  add('api_health', c.consecutiveApiFailures < l.apiFailurePauseThreshold, c.consecutiveApiFailures < l.apiFailurePauseThreshold ? 'APIs healthy' : `${c.consecutiveApiFailures} consecutive API failures`, c.consecutiveApiFailures, l.apiFailurePauseThreshold);
  add('no_opposite_copy', !c.oppositeCopyOpen, c.oppositeCopyOpen ? `an opposite-direction copied position on ${c.coin} is open (Hyperliquid nets positions per asset)` : 'no opposite copy');
  add('no_unmanaged_position', !c.unmanagedExchangePosition, c.unmanagedExchangePosition ? `exchange holds a ${c.coin} position not attributable to copies` : 'exchange position consistent');

  const failed = checks.filter(x => !x.passed);
  return { passed: failed.length === 0, checks, failed };
}
