import { z } from 'zod';

/**
 * All runtime settings. Validated here (backend) and mirrored by the dashboard forms.
 * Every option is documented in docs/CONFIGURATION.md.
 */
const assetList = z.array(z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9]+$/, 'asset symbols are alphanumeric')).max(300);

export const SIZING_MODES = ['fixed_usd', 'pct_account', 'multiplier', 'proportional', 'tiered'] as const;

export const TradingSettings = z.object({
  mode: z.enum(['paper', 'live']).default('paper'),
  /** must be set explicitly (dashboard confirmation) before live orders are ever sent */
  liveConfirmed: z.boolean().default(false),
  sizingMode: z.enum(SIZING_MODES).default('tiered'),
  /** fixed_usd: notional USD per new copied position */
  fixedUsd: z.number().positive().max(1_000_000).default(25),
  /** pct_account: notional = equity × pct / 100 */
  pctAccount: z.number().positive().max(1000).default(5),
  /** multiplier: our size = source size × multiplier (requires source size) */
  multiplier: z.number().positive().max(1000).default(1),
  /** proportional: our notional/equity = source notional/source equity × proportionalPct/100 (requires both) */
  proportionalPct: z.number().positive().max(1000).default(100),
  /**
   * tiered: notional = a base × a percentage picked by how many copies are already open and the
   * trader's Invo win rate (unknown win rate counts as below the threshold). The base of each row is
   * the whole account value, or what is left of it after the value of the open positions:
   *   fewer than tierOpenPositions open → tierHighPct (win rate ≥ tierWinRatePct) or tierLowPct
   *   tierOpenPositions or more open    → tierBusyPct (win rate ≥ tierWinRatePct) or tierBusyLowPct
   */
  tierOpenPositions: z.number().int().min(1).max(200).default(4),
  tierWinRatePct: z.number().min(0).max(100).default(85),
  tierHighPct: z.number().positive().max(100).default(20),
  tierLowPct: z.number().positive().max(100).default(10),
  tierBusyPct: z.number().positive().max(100).default(25),
  tierBusyLowPct: z.number().positive().max(100).default(10),
  /** base for the "fewer than tierOpenPositions open" row: account_value = the whole balance, free_cash = what is left */
  tierBase: z.enum(['account_value', 'free_cash']).default('account_value'),
  /** base for the "tierOpenPositions or more open" row */
  tierBusyBase: z.enum(['account_value', 'free_cash']).default('free_cash'),
  maxPositionUsd: z.number().positive().default(250),
  /** computed size above maxPositionUsd: reject the trade, or cap it (logged deviation) */
  sizeOverCapPolicy: z.enum(['reject', 'cap']).default('reject'),
  maxOpenPositions: z.number().int().min(1).max(200).default(10),
  maxLeverage: z.number().int().min(1).max(100).default(10),
  /** copy = use the source leverage; fixed = always fixedLeverage (explicit, logged deviation) */
  leverageMode: z.enum(['copy', 'fixed']).default('copy'),
  fixedLeverage: z.number().int().min(1).max(100).default(3),
  /** source leverage above maxLeverage: reject the trade, or cap it (logged deviation) */
  leverageOverCapPolicy: z.enum(['reject', 'cap']).default('reject'),
  /** an open copied position on the same coin already uses a different leverage */
  leverageMismatchPolicy: z.enum(['reject', 'use_existing']).default('use_existing'),
  /**
   * Copies use at most this % of the coin's maximum leverage on Hyperliquid (rounded down, at least 1x).
   * Hyperliquid's maintenance margin is half the initial margin at the coin's maximum, so a copy at a
   * coin's maximum is liquidated after about half the move its leverage suggests (UMA allows 3x: a 3x
   * short is liquidated after a ~14% rise, where the trader's own 3x position may survive). null = off.
   */
  coinLeverageCapPct: z.number().min(1).max(100).nullable().default(null),
  /** a trade above that share: copy it at the lower leverage (same position size, more margin), or skip it */
  coinLeverageCapPolicy: z.enum(['lower', 'skip']).default('lower'),
  marginMode: z.enum(['isolated', 'cross']).default('isolated'),
  allowedAssets: assetList.default([]),
  blockedAssets: assetList.default([]),
  copyIncreases: z.boolean().default(true),
  copyReductions: z.boolean().default(true),
  paperInitialBalance: z.number().positive().max(10_000_000).default(1000),
}).strict();

export const DiscoverySettings = z.object({
  autoDiscover: z.boolean().default(false),
  autoFollow: z.boolean().default(false),
  intervalMinutes: z.number().int().min(15).max(10080).default(360),
  maxFollowed: z.number().int().min(1).max(200).default(10),
  minClosedPositions: z.number().int().min(0).default(100),
  minDaysActive: z.number().int().min(0).default(90),
  minWinRate: z.number().min(0).max(100).default(75),
  minPercentReturn: z.number().default(500),
  minWinLossRatio: z.number().min(0).default(3),
  /** null = no limit */
  maxLosses: z.number().int().min(0).nullable().default(null),
  /** only applied if Invo provides drawdown data; otherwise the criterion is reported as "no data" and fails closed */
  maxDrawdownPct: z.number().min(0).max(100).nullable().default(null),
  excludeLiquidated: z.boolean().default(true),
  feedPagesToScan: z.number().int().min(0).max(20).default(5),
  /**
   * follow here, automatically, everyone the connected Invo account follows (checked every
   * invoImportIntervalMinutes). Never re-follows blacklisted traders or ones you unfollowed here.
   */
  autoImportInvoFollows: z.boolean().default(false),
  /**
   * follow here, automatically, every portfolio the connected Invo account watches, live portfolios
   * included (checked every invoImportIntervalMinutes). Owners not followed here are followed for those
   * portfolios only. Never re-follows blacklisted traders, or portfolios or traders you unfollowed here.
   */
  autoImportInvoPortfolios: z.boolean().default(false),
  invoImportIntervalMinutes: z.number().int().min(5).max(1440).default(10),
  /** unfollowing a trader or portfolio here leaves the Invo follow in place (off: it is unfollowed on Invo too) */
  neverUnfollowOnInvo: z.boolean().default(false),
}).strict();

export const RiskSettings = z.object({
  /** realised + unrealised loss since 00:00 UTC that pauses new entries */
  maxDailyLossUsd: z.number().positive().nullable().default(100),
  /** peak-to-current equity drawdown % that pauses new entries */
  maxDrawdownPct: z.number().positive().max(100).nullable().default(25),
  maxTotalExposureUsd: z.number().positive().default(2000),
  maxExposurePerAssetUsd: z.number().positive().default(500),
  maxExposurePerTraderUsd: z.number().positive().default(500),
  /**
   * an entry or increase that would take the trader past their limit (maxExposurePerTraderUsd, or the
   * trader's own override): cap = shrink it so the trader's total equals the limit (rejected only when
   * the room left is below the minimum trade); reject = reject it
   */
  traderLimitPolicy: z.enum(['cap', 'reject']).default('cap'),
  /**
   * per-trader dollar limit by the trader's Invo win rate instead of maxExposurePerTraderUsd: High at or
   * above traderLimitWinRatePct, Low below it or when unknown. Off by default. A trader's own limit
   * (trader page) still takes precedence.
   */
  traderLimitByWinRate: z.boolean().default(false),
  traderLimitWinRatePct: z.number().min(0).max(100).default(85),
  traderLimitHighUsd: z.number().positive().default(500),
  traderLimitLowUsd: z.number().positive().default(250),
  /**
   * at most this many copies of one trader open at once (new positions beyond it are rejected); null =
   * no limit (default). A trader's own number (trader page) applies even when this is off.
   */
  maxOpenCopiesPerTrader: z.number().int().min(1).max(200).nullable().default(null),
  /** entries/increases older than this are rejected; exits are always honoured */
  maxSignalAgeSec: z.number().int().min(5).max(86400).default(120),
  /** keep this much margin free after an entry */
  minFreeMarginUsd: z.number().min(0).default(0),
  emergencyBehavior: z.enum(['close_all', 'halt_only']).default('close_all'),
  /** consecutive exchange/API failures before new entries are paused automatically */
  apiFailurePauseThreshold: z.number().int().min(1).max(100).default(5),
}).strict();

export const ExecutionSettings = z.object({
  maxSlippagePct: z.number().positive().max(10).default(1),
  /** market_ioc: IOC at mid ± maxSlippage. limit_ioc_source: IOC capped at source price ± maxSlippage */
  orderType: z.enum(['market_ioc', 'limit_ioc_source']).default('market_ioc'),
  executionTimeoutSec: z.number().int().min(3).max(120).default(20),
  /** retries for UNFILLED remainder of an order (only after the previous attempt's status is known) */
  maxRetries: z.number().int().min(0).max(10).default(2),
  retryDelayMs: z.number().int().min(100).max(60000).default(1500),
  /** Hyperliquid minimum order value is $10 */
  minTradeUsd: z.number().min(10).default(11),
  syncIntervalSec: z.number().int().min(5).max(3600).default(30),
  feedPollIntervalSec: z.number().int().min(2).max(300).default(5),
  sourceExitCheckIntervalSec: z.number().int().min(10).max(3600).default(60),
  /** how often to look for trades a followed trader opened without posting them (alert only) */
  unpostedTradeCheckIntervalSec: z.number().int().min(30).max(3600).default(60),
  /** how often each followed portfolio's open trades are read from Invo (one request per portfolio) */
  portfolioWatchIntervalSec: z.number().int().min(5).max(600).default(15),
  /** record copied positions on Invo (/dex/position/create|close). Live mode only. */
  invoRecordPositions: z.boolean().default(true),
  /** reconciliation tolerance as fraction of position size */
  reconcileTolerancePct: z.number().min(0).max(50).default(2),
}).strict();

export const NOTIFICATION_EVENTS = [
  'trader_followed', 'source_signal', 'trade_copied', 'trade_rejected', 'execution_failed',
  'position_closed', 'liquidation_warning', 'daily_summary', 'loss_threshold', 'api_failure', 'auth_expired',
  'worker_crash', 'emergency_stop', 'reconcile_mismatch', 'unposted_trade',
] as const;
export type NotificationEvent = typeof NOTIFICATION_EVENTS[number];

export const NotificationSettings = z.object({
  telegramEnabled: z.boolean().default(false),
  events: z.partialRecord(z.enum(NOTIFICATION_EVENTS), z.boolean()).default(
    Object.fromEntries(NOTIFICATION_EVENTS.map(e => [e, e !== 'source_signal'])) as Record<NotificationEvent, boolean>,
  ),
  dailySummaryHourUtc: z.number().int().min(0).max(23).default(20),
  /** warn when a copy's price is within this % of its liquidation price (again, louder, within a third of it) */
  liquidationWarningPct: z.number().min(0.5).max(50).default(3),
}).strict();

export const TraderOverride = z.object({
  sizingMode: z.enum(SIZING_MODES).optional(),
  fixedUsd: z.number().positive().optional(),
  pctAccount: z.number().positive().max(1000).optional(),
  multiplier: z.number().positive().max(1000).optional(),
  proportionalPct: z.number().positive().max(1000).optional(),
  maxLeverage: z.number().int().min(1).max(100).optional(),
  maxPositionUsd: z.number().positive().optional(),
  maxExposureUsd: z.number().positive().optional(),
  /** at most this many of this trader's copies open at once (overrides maxOpenCopiesPerTrader) */
  maxOpenCopies: z.number().int().min(1).max(200).optional(),
  allowedAssets: assetList.optional(),
  blockedAssets: assetList.optional(),
  copyIncreases: z.boolean().optional(),
  copyReductions: z.boolean().optional(),
}).strict();

/**
 * How the dashboard shows times. Display only: the bot's own logic (daily loss limit, daily summary hour,
 * alert texts) keeps working in UTC.
 */
export const DisplaySettings = z.object({
  /** 'local' = each browser's own time zone; 'America/New_York' = US Eastern (EST/EDT) */
  timeZone: z.enum(['local', 'America/New_York']).default('local'),
  /** 'auto' = the browser's usual clock; '12h' = with AM/PM; '24h' */
  clock: z.enum(['auto', '12h', '24h']).default('auto'),
}).strict();

export const SettingsSchemas = {
  trading: TradingSettings,
  discovery: DiscoverySettings,
  risk: RiskSettings,
  execution: ExecutionSettings,
  notifications: NotificationSettings,
  display: DisplaySettings,
} as const;

export type SettingsKey = keyof typeof SettingsSchemas;
export type AllSettings = {
  trading: z.infer<typeof TradingSettings>;
  discovery: z.infer<typeof DiscoverySettings>;
  risk: z.infer<typeof RiskSettings>;
  execution: z.infer<typeof ExecutionSettings>;
  notifications: z.infer<typeof NotificationSettings>;
  display: z.infer<typeof DisplaySettings>;
};
export type TraderOverrideT = z.infer<typeof TraderOverride>;

export function defaultSettings(): AllSettings {
  return {
    trading: TradingSettings.parse({}),
    discovery: DiscoverySettings.parse({}),
    risk: RiskSettings.parse({}),
    execution: ExecutionSettings.parse({}),
    notifications: NotificationSettings.parse({}),
    display: DisplaySettings.parse({}),
  };
}

/** Cross-field validation that a single object schema can't express. */
export function crossValidate(s: AllSettings): string[] {
  const errs: string[] = [];
  const overlap = s.trading.allowedAssets.filter(a => s.trading.blockedAssets.includes(a));
  if (overlap.length) errs.push(`assets both allowed and blocked: ${overlap.join(', ')}`);
  if (s.trading.fixedLeverage > s.trading.maxLeverage) errs.push('fixedLeverage exceeds maxLeverage');
  if (s.trading.maxPositionUsd > s.risk.maxTotalExposureUsd) errs.push('maxPositionUsd exceeds maxTotalExposureUsd');
  if (s.risk.maxExposurePerAssetUsd > s.risk.maxTotalExposureUsd) errs.push('maxExposurePerAssetUsd exceeds maxTotalExposureUsd');
  if (s.trading.sizingMode === 'fixed_usd' && s.trading.fixedUsd < s.execution.minTradeUsd) {
    errs.push(`fixedUsd (${s.trading.fixedUsd}) is below minTradeUsd (${s.execution.minTradeUsd})`);
  }
  if (s.trading.mode === 'live' && !s.trading.liveConfirmed) errs.push('live mode requires explicit liveConfirmed=true');
  return errs;
}
