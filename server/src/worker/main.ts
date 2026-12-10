import pg from 'pg';
import { loadEnv } from '../config/env.js';
import { createPool, dbHealthy } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { logger } from '../lib/logger.js';
import { errMsg } from '../lib/util.js';
import type { Ctx } from '../core/context.js';
import { baseContext, bootstrapEnvCredentials, loadCredentialedClients } from './bootstrap.js';
import { LoopRunner } from './loops.js';
import { drainCommands } from './commands.js';
import { FeedMonitor } from '../signals/monitor.js';
import { SignalProcessor } from '../signals/processor.js';
import { reconcile, recoverInflightOrders, recoverProcessingSignals } from '../positions/reconcile.js';
import { checkSourceExits } from '../signals/source-exits.js';
import { checkUnpostedTrades } from '../signals/unposted.js';
import { watchFollowedPortfolios } from '../signals/portfolio-watch.js';
import { checkInvoAppVersion } from '../invo/app-version.js';
import { autoImportInvoFollows, autoImportInvoPortfolios } from '../traders/invo-import.js';
import { refreshFollowedStats } from '../traders/stats-refresh.js';
import { checkLiquidationDistance } from '../positions/liquidation-watch.js';
import { DiscoveryService } from '../discovery/service.js';
import { NotificationService } from '../notifications/telegram.js';
import { TraderService } from '../traders/service.js';
import { PaperExchange } from '../exchange/paper.js';
import { activePositions } from '../positions/manager.js';
import { dailyPnl, peakEquity, realizedSince, startOfUtcDay } from '../risk/metrics.js';
import { exchangeFor } from '../core/context.js';
import { recordOpenOnInvo } from '../positions/invo-record.js';
import { checkPaperLiquidations } from '../positions/paper-liquidation.js';

const VERSION = process.env.APP_VERSION ?? '1.0.0';

export async function startWorker(ctx: Ctx, opts: { listen?: boolean; loadCredentials?: boolean } = {}) {
  const runner = new LoopRunner();
  const processor = new SignalProcessor(ctx);
  const feed = new FeedMonitor(ctx);
  const notifier = new NotificationService(ctx.db, ctx.settings, ctx.creds);
  const s = () => ctx.settings.getAll();

  // ── startup recovery (spec §8): exchange first, then DB, compare, never re-open ──
  const prevHb = await ctx.state.get<{ at: string; clean?: boolean }>('heartbeat');
  if (prevHb && !prevHb.clean) {
    await ctx.events.system('worker_restart', 'warn', `Worker restarted after unclean shutdown (last heartbeat ${prevHb.at})`);
    await ctx.events.notify('worker_crash', `Worker restarted after an unclean shutdown (last heartbeat ${prevHb.at}). Recovery ran automatically.`);
  }
  const settings0 = await s();
  await (ctx.exchanges.paper as PaperExchange).ensureAccount?.();
  const creds = opts.loadCredentials === false ? { problems: [] as string[] } : await loadCredentialedClients(ctx);
  for (const p of creds.problems) await ctx.events.system('credentials', 'error', p);
  const rec = await recoverInflightOrders(ctx).catch(e => { logger.error({ err: errMsg(e) }, 'order recovery failed'); return null; });
  const requeued = await recoverProcessingSignals(ctx);
  const rep = await reconcile(ctx, settings0.trading.mode);
  await ctx.events.system('worker_start', 'info', `Worker ${VERSION} started (mode ${settings0.trading.mode}); orders recovered: ${rec?.resolved ?? 'n/a'}, unresolved: ${rec?.stillUnknown ?? 'n/a'}, signals requeued: ${requeued}, reconcile: ${rep.ok ? 'ok' : 'BLOCKED'}`);
  const ts = await ctx.state.getTradingState();
  if (ts.state === 'running' && (!rep.ok || (rec?.stillUnknown ?? 1) > 0)) {
    await ctx.state.setTradingState('paused_entries', `startup recovery could not fully reconcile: ${rep.error ?? 'unresolved orders/mismatch'}`, 'worker', true);
    await ctx.events.notify('reconcile_mismatch', 'Worker restarted and could not reconcile state — new entries paused. Check the dashboard.');
  }

  runner.start({ name: 'commands', interval: () => 1, run: () => drainCommands(ctx) });
  runner.start({
    name: 'feed', interval: async () => (await s()).execution.feedPollIntervalSec,
    run: async () => {
      if (!ctx.invo) return;
      const r = await feed.poll();
      if (r.newSignals) runner.wake('signals');
    },
    onError: async (e, n) => {
      if (n === 3) await ctx.events.notify('api_failure', `Invo feed failing repeatedly: ${errMsg(e)}`);
    },
  });
  runner.start({ name: 'signals', interval: () => 1, run: () => processor.drain(50) });
  runner.start({ name: 'order_recovery', interval: () => 30, run: () => recoverInflightOrders(ctx) });
  // paper mode: simulate Hyperliquid liquidations (prices checked every few seconds)
  runner.start({ name: 'paper_liquidation', interval: () => 3, run: () => checkPaperLiquidations(ctx) });
  // Telegram warning when a copy's price nears its liquidation price (paper and live)
  runner.start({ name: 'liquidation_watch', interval: () => 15, run: async () => { await checkLiquidationDistance(ctx); } });
  runner.start({
    name: 'reconcile', interval: async () => (await s()).execution.syncIntervalSec,
    run: async () => {
      const mode = (await s()).trading.mode;
      const r = await reconcile(ctx, mode);
      if (mode === 'live') {
        const paperOpen = await activePositions(ctx.db, 'paper');
        if (paperOpen.length) await reconcile(ctx, 'paper');
      }
      const st = await ctx.state.getTradingState();
      if (r.blocked && st.state === 'running') {
        await ctx.state.setTradingState('paused_entries', `reconciliation: ${r.error ?? 'position mismatch'}`, 'worker', true);
      }
    },
  });
  runner.start({ name: 'risk_monitor', interval: () => 60, run: () => riskMonitor(ctx) });
  runner.start({ name: 'source_exits', interval: async () => (await s()).execution.sourceExitCheckIntervalSec, run: async () => {
    const r = await checkSourceExits(ctx);
    if (r.closesFound) runner.wake('signals');
  } });
  runner.start({ name: 'unposted_trades', interval: async () => (await s()).execution.unpostedTradeCheckIntervalSec, run: () => checkUnpostedTrades(ctx) });
  runner.start({ name: 'portfolio_watch', interval: async () => (await s()).execution.portfolioWatchIntervalSec, run: async () => {
    const r = await watchFollowedPortfolios(ctx);
    if (r.newSignals) runner.wake('signals');
  } });
  // daily (hourly retry after a failed check): does Invo want the bot's app version upgraded?
  runner.start({ name: 'invo_app_version', interval: () => 3600, run: async () => { await checkInvoAppVersion(ctx); } });
  // when switched on: follow here the traders the Invo account follows, then the portfolios it watches
  // (each gated by its own interval; traders first, so whole traders are not imported as portfolio-only)
  runner.start({ name: 'invo_import', interval: () => 60, run: async () => { await autoImportInvoFollows(ctx); await autoImportInvoPortfolios(ctx); } });
  // followed traders' Invo stats (win rate etc.), refreshed daily, a few per run
  runner.start({ name: 'trader_stats', interval: () => 300, run: async () => { await refreshFollowedStats(ctx); } });
  // profile photos of followed traders, every 6 hours (posts keep the posting traders' photos current)
  runner.start({
    name: 'trader_profiles', interval: () => 600,
    run: async () => {
      if (!ctx.invo) return;
      const last = await ctx.state.get<string>('last_profile_refresh_at');
      if (last && Date.now() - new Date(last).getTime() < 6 * 3600_000) return;
      await new TraderService(ctx).refreshProfiles();
      await ctx.state.set('last_profile_refresh_at', new Date().toISOString());
    },
  });
  runner.start({
    name: 'discovery', interval: () => 60,
    run: async () => {
      const d = (await s()).discovery;
      if (!d.autoDiscover || !ctx.invo) return;
      const last = await ctx.state.get<string>('last_discovery_at');
      if (last && Date.now() - new Date(last).getTime() < d.intervalMinutes * 60_000) return;
      await new DiscoveryService(ctx).run('scheduled');
    },
  });
  runner.start({ name: 'notifications', interval: () => 5, run: () => notifier.drain() });
  runner.start({
    name: 'maintenance', interval: () => 300,
    run: async () => {
      const ts = new TraderService(ctx);
      for (const r of (await ctx.db.query(`SELECT trader_id FROM followed_traders WHERE status='unfollowed' AND invo_follow_status='ok'`)).rows) {
        await ts.maybeInvoUnfollow(r.trader_id);
      }
      await ctx.db.query(`DELETE FROM sessions WHERE expires_at < now()`);
      await ctx.db.query(`DELETE FROM commands WHERE finished_at < now() - interval '30 days'`);
      // refresh Invo token proactively so expiry is detected before it matters
      if (ctx.invo) { try { await ctx.invo.ensureToken(); await ctx.state.markSync('invo', true); } catch (e) { await ctx.state.markSync('invo', false, errMsg(e)); } }
      // retry failed Invo position records (live only, bounded by status)
      for (const p of (await ctx.db.query(
        `SELECT p.id, p.coin, p.leverage, o.hl_action, o.hl_nonce, o.response FROM positions p
           JOIN LATERAL (SELECT hl_action, hl_nonce, response FROM orders WHERE position_id=p.id AND purpose='open'
                          AND status IN ('filled','partially_filled') AND hl_action IS NOT NULL ORDER BY created_at LIMIT 1) o ON true
          WHERE p.mode='live' AND p.status='open' AND p.invo_record_status='failed' AND p.invo_record_error NOT LIKE 'missing source%'
            AND p.opened_at > now() - interval '1 day'
            AND (SELECT count(*) FROM invo_reports r WHERE r.position_id=p.id AND r.kind='open') < 5`)).rows) {
        try {
          const a = await exchangeFor(ctx, 'live').getAsset(p.coin);
          await recordOpenOnInvo(ctx, p.id, {
            assetIndex: a.index, leverage: Number(p.leverage ?? 1), isolated: true, qtyBefore: null, qtyAfter: null,
            request: p.hl_action, response: p.response?.response ? p.response : null, nonceMs: Number(p.hl_nonce),
          });
        } catch { /* next round */ }
      }
    },
  });
  runner.start({ name: 'daily_summary', interval: () => 300, run: () => dailySummary(ctx) });
  runner.start({
    name: 'heartbeat', interval: () => 10,
    run: async () => {
      await ctx.state.set('heartbeat', { at: new Date().toISOString(), pid: process.pid, version: VERSION, clean: false, loops: [...runner.status.values()] });
    },
  });

  // LISTEN for immediate command pickup
  let listener: pg.Client | null = null;
  if (opts.listen !== false) {
    try {
      listener = new pg.Client({ connectionString: ctx.env.DATABASE_URL });
      await listener.connect();
      await listener.query('LISTEN copytrader_cmd');
      listener.on('notification', () => runner.wake('commands'));
      listener.on('error', e => logger.warn({ err: e.message }, 'listener error (commands still polled every second)'));
    } catch (e) { logger.warn({ err: errMsg(e) }, 'LISTEN unavailable; polling only'); }
  }

  return {
    runner,
    async stop() {
      await runner.stop();
      await ctx.state.set('heartbeat', { at: new Date().toISOString(), pid: process.pid, version: VERSION, clean: true, loops: [] });
      if (listener) await listener.end().catch(() => {});
    },
  };
}

/** Periodic snapshot + automatic pause when loss/drawdown limits are crossed. */
export async function riskMonitor(ctx: Ctx) {
  const st = await ctx.settings.getAll();
  const mode = st.trading.mode;
  let ex;
  try { ex = exchangeFor(ctx, mode); } catch { return; }
  const [acct, mids] = await Promise.all([ex.getAccount(), ex.getMids()]);
  await ctx.db.query(`INSERT INTO equity_snapshots(mode, equity, available, unrealized_pnl) VALUES ($1,$2,$3,$4)`,
    [mode, acct.equity, acct.available, acct.positions.reduce((s, p) => s + p.unrealizedPnl, 0)]);
  const positions = await activePositions(ctx.db, mode);
  const dpnl = await dailyPnl(ctx.db, mode, positions, mids, new Date());
  const peak = await peakEquity(ctx.db, mode, (await ctx.state.get<string>(`drawdown_reset_${mode}`)) ?? null);
  const ts = await ctx.state.getTradingState();
  const breaches: string[] = [];
  if (st.risk.maxDailyLossUsd !== null && dpnl <= -st.risk.maxDailyLossUsd) breaches.push(`daily loss $${(-dpnl).toFixed(2)} ≥ $${st.risk.maxDailyLossUsd}`);
  if (st.risk.maxDrawdownPct !== null && peak && peak > 0) {
    const dd = ((peak - acct.equity) / peak) * 100;
    if (dd >= st.risk.maxDrawdownPct) breaches.push(`drawdown ${dd.toFixed(1)}% ≥ ${st.risk.maxDrawdownPct}%`);
  }
  if (breaches.length && ts.state === 'running') {
    await ctx.state.setTradingState('paused_entries', `risk limit: ${breaches.join('; ')}`, 'worker', true);
    await ctx.events.risk('limit_breach', 'critical', `New entries paused: ${breaches.join('; ')}`, null);
    await ctx.events.notify('loss_threshold', `Risk limit hit — new entries paused (open positions still follow trader exits): ${breaches.join('; ')}`);
  }
}

async function dailySummary(ctx: Ctx) {
  const st = await ctx.settings.getAll();
  const now = new Date();
  if (now.getUTCHours() !== st.notifications.dailySummaryHourUtc) return;
  const key = now.toISOString().slice(0, 10);
  if ((await ctx.state.get<string>('daily_summary_sent')) === key) return;
  const mode = st.trading.mode;
  const realized = await realizedSince(ctx.db, mode, startOfUtcDay(now));
  const open = (await activePositions(ctx.db, mode)).length;
  const sig = (await ctx.db.query(`SELECT status, COUNT(*) c FROM signals WHERE detected_at >= $1 GROUP BY status`, [startOfUtcDay(now)])).rows;
  await ctx.events.notify('daily_summary', `Daily summary (${mode}) ${key}: realised P&L $${realized.toFixed(2)} net, open positions ${open}, signals: ${sig.map(r => `${r.status} ${r.c}`).join(', ') || 'none'}`);
  await ctx.state.set('daily_summary_sent', key);
}

// ── process entrypoint ──
if (import.meta.url === `file://${process.argv[1]}`) {
  process.env.SERVICE_NAME = 'worker';
  const env = loadEnv();
  const db = createPool(env.DATABASE_URL, 8);
  const ctx = baseContext(db, env);
  let handle: Awaited<ReturnType<typeof startWorker>> | null = null;
  const fatal = async (e: unknown) => {
    logger.fatal({ err: errMsg(e) }, 'worker crashed');
    try {
      await ctx.events.system('worker_crash', 'critical', `Worker crashed: ${errMsg(e)}`);
      await ctx.events.notify('worker_crash', `Worker crashed: ${errMsg(e)} — Docker will restart it.`);
    } catch { /* db may be down */ }
    process.exit(1);
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  const shutdown = async (sig: string) => {
    logger.info({ sig }, 'graceful shutdown');
    try { await handle?.stop(); } finally { await db.end().catch(() => {}); process.exit(0); }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  (async () => {
    for (let i = 0; !(await dbHealthy(db)); i++) {
      logger.warn('waiting for database…');
      await new Promise(r => setTimeout(r, Math.min(30_000, 1000 * 2 ** i)));
    }
    await migrate(db);
    await bootstrapEnvCredentials(ctx.creds, env);
    handle = await startWorker(ctx);
    logger.info('worker running');
  })().catch(fatal);
}
