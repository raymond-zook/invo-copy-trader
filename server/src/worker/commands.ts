import type { Ctx } from '../core/context.js';
import { exchangeFor } from '../core/context.js';
import { TraderService, type UnfollowPolicy } from '../traders/service.js';
import { DiscoveryService } from '../discovery/service.js';
import { SignalProcessor } from '../signals/processor.js';
import { adoptExchangeSize, reconcile, recoverInflightOrders } from '../positions/reconcile.js';
import { emergencyStop } from './emergency.js';
import { livePreflight, loadCredentialedClients } from './bootstrap.js';
import { mapPosition } from '../positions/manager.js';
import { PaperExchange } from '../exchange/paper.js';
import { recordTelegramOutcome, sendTelegram } from '../notifications/telegram.js';
import { errMsg } from '../lib/util.js';

export const COMMAND_KINDS = [
  'start_trading', 'pause_entries', 'resume', 'emergency_stop', 'close_position', 'run_discovery', 'follow', 'unfollow',
  'blacklist', 'unblacklist', 'reconcile_now', 'adopt_exchange_state', 'reset_paper', 'test_notification', 'reload_credentials',
  'resolve_review', 'reset_drawdown_peak', 'preflight', 'lookup_trader', 'trader_portfolios', 'follow_portfolio', 'unfollow_portfolio', 'search_traders', 'invo_following',
] as const;
export type CommandKind = typeof COMMAND_KINDS[number];

/** Execute one dashboard command. Everything with external side effects runs here, in the worker. */
export async function runCommand(ctx: Ctx, kind: CommandKind, payload: any, actor: string): Promise<unknown> {
  const traders = new TraderService(ctx);
  switch (kind) {
    case 'start_trading':
    case 'resume': {
      const st = await ctx.settings.getAll();
      const mode = st.trading.mode;
      if (mode === 'live') {
        if (!st.trading.liveConfirmed) throw new Error('Live mode is not confirmed in Settings → Trading');
        const pf = await livePreflight(ctx);
        if (!pf.ok) throw new Error(`Live preflight failed: ${pf.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`).join('; ')}`);
      }
      if (!ctx.invo) throw new Error('Invo credentials not configured — cannot read trader signals');
      await recoverInflightOrders(ctx);
      const rep = await reconcile(ctx, mode);
      if (rep.blocked) throw new Error(`Cannot start: exchange state not reconciled (${rep.error ?? rep.coins.filter(c => c.status === 'mismatch').map(c => c.coin).join(', ')})`);
      await ctx.state.set('consecutive_api_failures', 0);
      return ctx.state.setTradingState('running', `started by ${actor} (${mode})`, actor);
    }
    case 'pause_entries':
      return ctx.state.setTradingState('paused_entries', payload?.reason ?? `paused by ${actor}`, actor);
    case 'emergency_stop':
      return emergencyStop(ctx, actor, payload?.reason ?? 'manual emergency stop');
    case 'close_position': {
      const p = (await ctx.db.query('SELECT * FROM positions WHERE id=$1', [payload?.positionId])).rows[0];
      if (!p) throw new Error('position not found');
      if (!['open', 'needs_review'].includes(p.status)) throw new Error(`position is ${p.status}`);
      await recoverInflightOrders(ctx);
      const r = await new SignalProcessor(ctx).exit(null, { ...mapPosition(p), status: 'open' }, 'all', 'manual_close');
      await ctx.events.audit(actor, 'position.manual_close', p.id, r);
      return r;
    }
    case 'run_discovery':
      return new DiscoveryService(ctx).run('manual', actor);
    case 'follow':
      return traders.follow(String(payload?.invoUserId ?? '').trim(), 'manual', actor);
    case 'unfollow':
      return traders.unfollow(String(payload?.traderId), (payload?.policy ?? 'manage_until_close') as UnfollowPolicy, actor);
    case 'blacklist':
      return traders.blacklist(String(payload?.traderId), payload?.reason ?? null, actor, payload?.policy ?? 'manage_until_close');
    case 'unblacklist':
      return traders.unblacklist(String(payload?.traderId), actor);
    case 'invo_following':
      return traders.invoFollowing();
    case 'search_traders':
      return traders.search(String(payload?.query ?? ''));
    case 'trader_portfolios':
      return traders.portfolios(String(payload?.traderId ?? ''));
    case 'follow_portfolio':
      return traders.followPortfolio(String(payload?.traderId ?? ''), String(payload?.portfolioId ?? ''), actor);
    case 'unfollow_portfolio':
      return traders.unfollowPortfolio(String(payload?.traderId ?? ''), String(payload?.portfolioId ?? ''), actor);
    case 'lookup_trader': {
      const id = await traders.resolveId(String(payload?.invoUserId ?? '').trim());
      await traders.upsertTrader(id);
      return traders.refreshStats(id);
    }
    case 'reconcile_now': {
      await recoverInflightOrders(ctx);
      return reconcile(ctx, (await ctx.settings.getAll()).trading.mode);
    }
    case 'adopt_exchange_state':
      return adoptExchangeSize(ctx, payload?.mode ?? (await ctx.settings.getAll()).trading.mode, String(payload?.coin), actor);
    case 'reset_paper': {
      const open = (await ctx.db.query(`SELECT COUNT(*) c FROM positions WHERE mode='paper' AND status IN ('opening','open','closing','needs_review')`)).rows[0].c;
      if (Number(open) > 0) throw new Error('close all paper positions before resetting the paper account');
      const bal = Number(payload?.balance ?? (await ctx.settings.getAll()).trading.paperInitialBalance);
      await (ctx.exchanges.paper as PaperExchange).resetAccount(bal);
      await ctx.db.query(`DELETE FROM equity_snapshots WHERE mode='paper'`);
      return { balance: bal };
    }
    case 'test_notification': {
      const token = await ctx.creds.get('telegram_bot_token');
      const chat = await ctx.creds.get('telegram_chat_id');
      if (!token || !chat) throw new Error('Telegram bot token and chat id must be configured');
      try { await sendTelegram(token, chat, '[CopyTrader] Test notification ✅'); } catch (e) { await recordTelegramOutcome(ctx.creds, e); throw e; }
      await recordTelegramOutcome(ctx.creds, null);
      return { sent: true };
    }
    case 'reload_credentials': {
      const r = await loadCredentialedClients(ctx);
      if (ctx.invo) {
        try { await ctx.invo.refreshAccessToken(); } catch (e) { r.problems.push(`Invo: ${errMsg(e)}`); }
      }
      if (ctx.exchanges.live) {
        try { await exchangeFor(ctx, 'live').getAccount(); await ctx.creds.setStatus('hl_wallet_address', 'valid'); } catch (e) { r.problems.push(`Hyperliquid: ${errMsg(e)}`); }
      }
      return r;
    }
    case 'preflight':
      return livePreflight(ctx);
    case 'resolve_review': {
      const p = (await ctx.db.query('SELECT * FROM positions WHERE id=$1', [payload?.positionId])).rows[0];
      if (!p) throw new Error('position not found');
      if (payload?.action === 'resume_auto') {
        await ctx.db.query(`UPDATE positions SET management='auto', status=CASE WHEN status='needs_review' THEN 'open' ELSE status END WHERE id=$1`, [p.id]);
      } else if (payload?.action === 'mark_closed') {
        await ctx.db.query(`UPDATE positions SET status='closed', closed_at=now(), close_reason='marked closed by user', size=0 WHERE id=$1`, [p.id]);
        await ctx.db.query(`INSERT INTO position_updates(position_id, kind, size_before, size_after, note) VALUES ($1,'status_change',$2,0,$3)`, [p.id, p.size, `marked closed by ${actor}`]);
      } else throw new Error('unknown action');
      await ctx.events.audit(actor, 'position.resolve_review', p.id, payload);
      return { ok: true };
    }
    case 'reset_drawdown_peak': {
      const mode = (await ctx.settings.getAll()).trading.mode;
      await ctx.state.set(`drawdown_reset_${mode}`, new Date().toISOString());
      return { ok: true };
    }
  }
}

/** Claim pending commands one by one. */
export async function drainCommands(ctx: Ctx): Promise<number> {
  let count = 0;
  for (;;) {
    const c = (await ctx.db.query(
      `UPDATE commands SET status='running', started_at=now() WHERE id = (
         SELECT id FROM commands WHERE status='pending' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)).rows[0];
    if (!c) return count;
    count++;
    try {
      if (!(COMMAND_KINDS as readonly string[]).includes(c.kind)) throw new Error(`unknown command ${c.kind}`);
      const result = await runCommand(ctx, c.kind, c.payload, c.created_by ?? 'user');
      await ctx.db.query(`UPDATE commands SET status='done', result=$2, finished_at=now() WHERE id=$1`, [c.id, JSON.stringify(result ?? null)]);
    } catch (e) {
      await ctx.db.query(`UPDATE commands SET status='failed', result=$2, finished_at=now() WHERE id=$1`, [c.id, JSON.stringify({ error: errMsg(e) })]);
    }
    await ctx.events.publish({ type: 'command', id: c.id });
  }
}
