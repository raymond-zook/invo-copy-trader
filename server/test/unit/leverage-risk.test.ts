import { describe, expect, it } from 'vitest';
import { coinLeverageCap, liquidationRoomPct, loweredNote, resolveLeverage, type LeverageParams } from '../../src/copy/leverage.js';
import { paperLiquidationPx } from '../../src/exchange/paper.js';
import { evaluateEntryRisk, type RiskContext, type RiskLimits } from '../../src/risk/engine.js';

const L: LeverageParams = { leverageMode: 'copy', fixedLeverage: 3, maxLeverage: 10, leverageOverCapPolicy: 'reject', leverageMismatchPolicy: 'use_existing', marginMode: 'isolated' };
const A = { maxLeverage: 20 };

describe('leverage resolution', () => {
  it('copies source leverage', () => { const r = resolveLeverage(L, 5, A, null); expect(r.ok && r.leverage).toBe(5); });
  it('rejects above cap by default', () => { expect(resolveLeverage(L, 15, A, null).ok).toBe(false); });
  it('caps with explicit deviation when configured', () => {
    const r = resolveLeverage({ ...L, leverageOverCapPolicy: 'cap' }, 15, A, null);
    expect(r.ok && r.leverage).toBe(10);
    expect(r.ok && r.deviations[0]).toMatch(/capped/);
  });
  it('respects the asset max', () => {
    const r = resolveLeverage({ ...L, maxLeverage: 50, leverageOverCapPolicy: 'cap' }, 40, A, null);
    expect(r.ok && r.leverage).toBe(20);
  });
  it('refuses unknown source leverage in copy mode', () => { expect(resolveLeverage(L, null, A, null).ok).toBe(false); });
  it('fixed mode logs deviation', () => {
    const r = resolveLeverage({ ...L, leverageMode: 'fixed' }, 7, A, null);
    expect(r.ok && r.leverage).toBe(3);
    expect(r.ok && r.deviations.length).toBe(1);
  });
  it('existing position leverage wins (one leverage per asset on HL) or rejects', () => {
    const r = resolveLeverage(L, 5, A, { leverage: 3, leverageType: 'isolated' });
    expect(r.ok && r.leverage).toBe(3);
    expect(r.ok && r.needsUpdate).toBe(false);
    expect(resolveLeverage({ ...L, leverageMismatchPolicy: 'reject' }, 5, A, { leverage: 3, leverageType: 'isolated' }).ok).toBe(false);
  });
});

describe("coin leverage share (at most a % of the coin's maximum leverage)", () => {
  const UMA = { maxLeverage: 3, name: 'UMA' };
  const DOGE = { maxLeverage: 10, name: 'DOGE' };
  const on = { ...L, coinLeverageCapPct: 50, coinLeverageCapPolicy: 'lower' as const };

  it('is off unless set: a 3x copy of a 3x-max coin stays 3x', () => {
    const r = resolveLeverage(L, 3, UMA, null, 'short');
    expect(r.ok && r.leverage).toBe(3);
    expect(r.ok && r.deviations).toEqual([]);
    expect(resolveLeverage({ ...L, coinLeverageCapPct: null }, 3, UMA, null).ok && true).toBe(true);
  });

  it('lowers the leverage to the share, saying how much further liquidation is', () => {
    const r = resolveLeverage(on, 3, UMA, null, 'short');
    expect(r.ok && r.leverage).toBe(1);
    expect(r.ok && r.deviations).toEqual(["leverage lowered from 3x to 1x (copies use at most 50% of UMA's 3x maximum on Hyperliquid): liquidation 71% away instead of 14%"]);
    const d = resolveLeverage(on, 10, DOGE, null, 'long');
    expect(d.ok && d.leverage).toBe(5);
    expect(d.ok && d.deviations[0]).toMatch(/from 10x to 5x .*liquidation 16% away instead of 5%$/);
  });

  it('leaves trades within the share alone', () => {
    const r = resolveLeverage(on, 4, DOGE, null, 'long');
    expect(r.ok && r.leverage).toBe(4);
    expect(r.ok && r.deviations).toEqual([]);
    expect(resolveLeverage(on, 10, { maxLeverage: 40, name: 'BTC' }, null, 'long').ok).toBe(true);
    const btc = resolveLeverage(on, 10, { maxLeverage: 40, name: 'BTC' }, null, 'long');
    expect(btc.ok && btc.leverage).toBe(10);
  });

  it('rounds down and never goes below 1x', () => {
    expect(coinLeverageCap(3, 50)).toBe(1);
    expect(coinLeverageCap(3, 67)).toBe(2);
    expect(coinLeverageCap(5, 50)).toBe(2);
    expect(coinLeverageCap(20, 35)).toBe(7);
    expect(coinLeverageCap(1, 50)).toBe(1);
    expect(coinLeverageCap(40, 100)).toBe(40);
  });

  it('skip policy: the trade is not copied, and the reason says why', () => {
    const r = resolveLeverage({ ...on, coinLeverageCapPolicy: 'skip' }, 3, UMA, null, 'short');
    expect(r).toEqual({ ok: false, reason: "leverage 3x is more than 50% of UMA's 3x maximum on Hyperliquid (liquidation would be 14% away)" });
    expect(resolveLeverage({ ...on, coinLeverageCapPolicy: 'skip' }, 1, UMA, null, 'short').ok).toBe(true);
  });

  it('applies after your max leverage, and in fixed mode too', () => {
    const r = resolveLeverage({ ...on, leverageOverCapPolicy: 'cap', maxLeverage: 8 }, 20, DOGE, null, 'long');
    expect(r.ok && r.leverage).toBe(5);
    expect(r.ok && r.deviations.length).toBe(2);
    const f = resolveLeverage({ ...on, leverageMode: 'fixed', fixedLeverage: 3 }, 3, UMA, null, 'long');
    expect(f.ok && f.leverage).toBe(1);
  });

  it('an open position on the coin keeps its leverage (Hyperliquid has one per coin)', () => {
    const r = resolveLeverage(on, 3, UMA, { leverage: 3, leverageType: 'isolated' }, 'short');
    expect(r.ok && r.leverage).toBe(3);
    expect(r.ok && r.deviations.map(d => d.slice(0, 22))).toEqual(['leverage lowered from ', 'using existing positio']);
  });

  it('without a known side the message just leaves out the liquidation distance', () => {
    const r = resolveLeverage(on, 3, UMA, null);
    expect(r.ok && r.deviations).toEqual(["leverage lowered from 3x to 1x (copies use at most 50% of UMA's 3x maximum on Hyperliquid)"]);
  });

  it('reports the lowering for the copy alert, only when the copy really uses the lower leverage', () => {
    const r = resolveLeverage(on, 3, UMA, null, 'short');
    expect(r.ok && r.lowered).toEqual({ from: 3, to: 1, roomFromPct: expect.closeTo(14.2857, 3), roomToPct: expect.closeTo(71.4286, 3) });
    expect(loweredNote(r.ok ? r.lowered : undefined)).toBe(', at 1x instead of 3x (liquidation 71% away instead of 14%)');
    expect(loweredNote({ from: 3, to: 1 })).toBe(', at 1x instead of 3x');
    expect(loweredNote(undefined)).toBe('');
    const same = resolveLeverage(on, 3, UMA, { leverage: 1, leverageType: 'isolated' }, 'short');
    expect(same.ok && same.lowered?.to).toBe(1);
    const other = resolveLeverage(on, 3, UMA, { leverage: 3, leverageType: 'isolated' }, 'short');
    expect(other.ok && other.lowered).toBeUndefined();
    const untouched = resolveLeverage(on, 4, DOGE, null, 'long');
    expect(untouched.ok && untouched.lowered).toBeUndefined();
  });

  it("the liquidation distance matches the paper exchange's liquidation price", () => {
    for (const [lev, max] of [[3, 3], [1, 3], [10, 10], [5, 10], [10, 40], [25, 25]]) {
      expect(liquidationRoomPct('long', lev, max)).toBeCloseTo((1 - paperLiquidationPx(1, 100, lev, max) / 100) * 100, 9);
      expect(liquidationRoomPct('short', lev, max)).toBeCloseTo((paperLiquidationPx(-1, 100, lev, max) / 100 - 1) * 100, 9);
    }
    expect(liquidationRoomPct('short', 3, 3)).toBeCloseTo(14.2857, 3);
    expect(liquidationRoomPct('long', 1, 3)).toBe(100);
  });
});

const limits: RiskLimits = { maxDailyLossUsd: 100, maxDrawdownPct: 25, maxTotalExposureUsd: 1000, maxExposurePerAssetUsd: 300, maxExposurePerTraderUsd: 400, maxOpenPositions: 3, maxSignalAgeSec: 120, minFreeMarginUsd: 0, apiFailurePauseThreshold: 5, allowedAssets: [], blockedAssets: [] };
const ok: RiskContext = { tradingState: 'running', kind: 'open', coin: 'SOL', direction: 'long', orderNotional: 50, leverage: 5, signalAgeSec: 3, dailyPnl: 0, equity: 1000, peakEquity: 1000, available: 900, totalExposure: 0, assetExposure: 0, traderExposure: 0, traderExposureLimit: null, openPositions: 0, consecutiveApiFailures: 0, oppositeCopyOpen: false, unmanagedExchangePosition: false, assetKnown: true, assetDelisted: false, reconcileBlocked: false };
const fail = (patch: Partial<RiskContext>, l: Partial<RiskLimits> = {}) => evaluateEntryRisk({ ...limits, ...l }, { ...ok, ...patch }).failed.map(f => f.rule);

describe('risk engine', () => {
  it('passes a clean entry', () => expect(evaluateEntryRisk(limits, ok).passed).toBe(true));
  it('paused state blocks entries', () => expect(fail({ tradingState: 'paused_entries' })).toEqual(['trading_state']));
  it('stale signal', () => expect(fail({ signalAgeSec: 500 })).toEqual(['signal_fresh']));
  it('unknown signal time fails closed', () => expect(fail({ signalAgeSec: null })).toEqual(['signal_fresh']));
  it('daily loss', () => expect(fail({ dailyPnl: -100 })).toEqual(['daily_loss']));
  it('drawdown', () => expect(fail({ equity: 700, peakEquity: 1000 })).toEqual(['max_drawdown']));
  it('per-trader open-copy limit: off unless set, new positions only', () => {
    expect(fail({ traderOpenCopies: 9 })).toEqual([]);
    expect(fail({ traderOpenCopies: 9, traderOpenCopiesLimit: null })).toEqual([]);
    expect(fail({ traderOpenCopies: 2, traderOpenCopiesLimit: 3 })).toEqual([]);
    expect(fail({ traderOpenCopies: 3, traderOpenCopiesLimit: 3 })).toEqual(['max_trader_open_copies']);
    expect(fail({ traderOpenCopies: 3, traderOpenCopiesLimit: 3, kind: 'increase' })).toEqual([]);
    expect(evaluateEntryRisk(limits, { ...ok, traderOpenCopies: 1, traderOpenCopiesLimit: 1 }).failed[0].message).toBe('this trader already has 1 open copy (max 1)');
  });
  it('the trader limit message says why when it comes from the win rate', () => {
    const r = evaluateEntryRisk(limits, { ...ok, traderExposure: 240, traderExposureLimit: 250, traderLimitNote: 'win rate 80%, below 85%' });
    expect(r.failed.map(f => f.message)).toEqual(['trader exposure would be $290.00 (max $250, win rate 80%, below 85%)']);
    expect(evaluateEntryRisk(limits, { ...ok, traderExposure: 380 }).failed.map(f => f.message)).toEqual(['trader exposure would be $430.00 (max $400)']);
  });
  it('max open positions (open only)', () => {
    expect(fail({ openPositions: 3 })).toEqual(['max_open_positions']);
    expect(fail({ openPositions: 3, kind: 'increase' })).toEqual([]);
  });
  it('total / asset / trader exposure', () => {
    expect(fail({ totalExposure: 980 })).toEqual(['max_total_exposure']);
    expect(fail({ assetExposure: 260 })).toEqual(['max_asset_exposure']);
    expect(fail({ traderExposure: 360 })).toEqual(['max_trader_exposure']);
    expect(fail({ traderExposure: 100, traderExposureLimit: 120 })).toEqual(['max_trader_exposure']);
  });
  it('insufficient margin', () => expect(fail({ available: 5 })).toEqual(['sufficient_margin']));
  it('assets allowed / blocked / unknown', () => {
    expect(fail({}, { allowedAssets: ['BTC'] })).toEqual(['asset_allowed']);
    expect(fail({}, { blockedAssets: ['SOL'] })).toEqual(['asset_not_blocked']);
    expect(fail({ assetKnown: false })).toEqual(['asset_known']);
  });
  it('API failures, opposite copies, unmanaged positions, reconciliation', () => {
    expect(fail({ consecutiveApiFailures: 5 })).toEqual(['api_health']);
    expect(fail({ oppositeCopyOpen: true })).toEqual(['no_opposite_copy']);
    expect(fail({ unmanagedExchangePosition: true })).toEqual(['no_unmanaged_position']);
    expect(fail({ reconcileBlocked: true })).toEqual(['reconciliation']);
  });
});
