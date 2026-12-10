import type pg from 'pg';
import type { Env } from '../config/env.js';
import type { Ctx } from '../core/context.js';
import { SettingsService } from '../settings/service.js';
import { StateStore } from '../state/store.js';
import { EventBus } from '../audit/events.js';
import { CredentialStore } from '../crypto/credentials.js';
import { parseMasterKey } from '../crypto/secrets.js';
import { HlInfo, HL_URLS, HyperliquidLive } from '../hyperliquid/client.js';
import { PaperExchange } from '../exchange/paper.js';
import { InvoAuthError, InvoClient, jwtExpiry } from '../invo/client.js';
import { sleep } from '../lib/util.js';
import { ethers } from 'ethers';

/** Copy credentials supplied via env into the encrypted store (first start convenience). */
export async function bootstrapEnvCredentials(creds: CredentialStore, env: Env) {
  const existing = new Set((await creds.list()).filter(c => c.configured).map(c => c.kind));
  if (env.INVO_REFRESH_TOKEN && !existing.has('invo_refresh_token')) await creds.set('invo_refresh_token', env.INVO_REFRESH_TOKEN, jwtExpiry(env.INVO_REFRESH_TOKEN));
  if (env.HL_AGENT_KEY && !existing.has('hl_agent_key')) await creds.set('hl_agent_key', env.HL_AGENT_KEY);
  if (env.WALLET_ADDRESS && !existing.has('hl_wallet_address')) await creds.set('hl_wallet_address', env.WALLET_ADDRESS);
  if (env.TELEGRAM_BOT_TOKEN && !existing.has('telegram_bot_token')) await creds.set('telegram_bot_token', env.TELEGRAM_BOT_TOKEN);
  if (env.TELEGRAM_CHAT_ID && !existing.has('telegram_chat_id')) await creds.set('telegram_chat_id', env.TELEGRAM_CHAT_ID);
}

export function baseContext(db: pg.Pool, env: Env): Ctx {
  const settings = new SettingsService(db);
  const market = new HlInfo(HL_URLS.mainnet);
  return {
    db, env, settings,
    state: new StateStore(db),
    events: new EventBus(db),
    creds: new CredentialStore(db, parseMasterKey(env.MASTER_KEY)),
    exchanges: {
      paper: new PaperExchange(db, market, { initialBalance: 1000, takerFeeRate: 0.00045, builderFeeRate: env.HL_BUILDER_FEE_TENTHS_BPS / 100_000, simulatedSlippageBps: 2 }),
      live: null,
    },
    invo: null,
    now: () => new Date(),
    sleep,
  };
}

/** (Re)build credentialed clients from the encrypted store. Safe to call repeatedly. */
export async function loadCredentialedClients(ctx: Ctx): Promise<{ live: boolean; invo: boolean; problems: string[] }> {
  const problems: string[] = [];
  const agentKey = await ctx.creds.get('hl_agent_key');
  const wallet = await ctx.creds.get('hl_wallet_address');
  ctx.exchanges.live = null;
  if (agentKey && wallet) {
    try {
      if (!ethers.isAddress(wallet)) throw new Error('wallet address is not a valid 0x address');
      ctx.exchanges.live = new HyperliquidLive({
        network: ctx.env.HL_NETWORK, agentKey, walletAddress: wallet,
        builder: ctx.env.HL_BUILDER_ADDRESS ? { address: ctx.env.HL_BUILDER_ADDRESS, feeTenthsBps: ctx.env.HL_BUILDER_FEE_TENTHS_BPS } : undefined,
      });
    } catch (e) {
      problems.push(`Hyperliquid credentials invalid: ${(e as Error).message}`);
      await ctx.creds.setStatus('hl_agent_key', 'invalid', (e as Error).message);
    }
  }
  const refresh = await ctx.creds.get('invo_refresh_token');
  ctx.invo = null;
  if (refresh) {
    const cachedAccess = await ctx.creds.get('invo_access_token');
    ctx.invo = new InvoClient(
      {
        baseUrl: ctx.env.INVO_API_BASE, appVersion: ctx.env.INVO_APP_VERSION, appRelease: ctx.env.INVO_APP_RELEASE,
        appBuildNumber: ctx.env.INVO_APP_BUILD_NUMBER, initialAccessToken: cachedAccess,
      },
      {
        getRefreshToken: () => ctx.creds.get('invo_refresh_token'),
        onAccessToken: async (tok, exp) => {
          await ctx.creds.set('invo_access_token', tok, exp, 'valid');
          await ctx.creds.setStatus('invo_refresh_token', 'valid');
        },
        onAuthFailure: async (err: InvoAuthError) => {
          await ctx.creds.setStatus('invo_refresh_token', err.reason === 'expired' ? 'expired' : 'invalid', err.message);
          const last = await ctx.state.get<string>('auth_alert_at');
          if (!last || Date.now() - new Date(last).getTime() > 6 * 3600_000) {
            await ctx.state.set('auth_alert_at', new Date().toISOString());
            await ctx.events.system('invo_auth_failed', 'critical', `Invo authentication failed: ${err.message}. Re-enter the refresh token in Settings → Connections.`);
            await ctx.events.notify('auth_expired', `Invo login expired/invalid: ${err.message}. Re-authenticate in the dashboard. Exits are still checked against Hyperliquid, but new signals cannot be read.`);
          }
        },
      });
  }
  return { live: !!ctx.exchanges.live, invo: !!ctx.invo, problems };
}

/**
 * Live-mode preflight run before trading is (re)started: agent key ↔ wallet sanity,
 * builder fee approval, account readable.
 */
export async function livePreflight(ctx: Ctx): Promise<{ ok: boolean; checks: { name: string; ok: boolean; detail: string }[] }> {
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  const live = ctx.exchanges.live as HyperliquidLive | null;
  if (!live) return { ok: false, checks: [{ name: 'hyperliquid_credentials', ok: false, detail: 'agent key / wallet not configured' }] };
  try {
    const acct = await live.getAccount();
    checks.push({ name: 'account_readable', ok: true, detail: `equity $${acct.equity.toFixed(2)}, available $${acct.available.toFixed(2)}` });
    checks.push({ name: 'account_funded', ok: acct.equity >= 10, detail: acct.equity >= 10 ? 'funded' : 'equity below $10' });
  } catch (e) { checks.push({ name: 'account_readable', ok: false, detail: (e as Error).message }); }
  const reporting = (await ctx.settings.getAll()).execution.invoRecordPositions;
  if (!reporting) {
    checks.push({ name: 'builder_fee_approved', ok: true, detail: 'not needed: reporting to Invo is off, so orders carry no Invo builder fee' });
  } else if (ctx.env.HL_BUILDER_ADDRESS && ctx.env.HL_BUILDER_FEE_TENTHS_BPS > 0) {
    try {
      const max = await live.info.maxBuilderFee(live.walletAddress, ctx.env.HL_BUILDER_ADDRESS);
      const ok = max >= ctx.env.HL_BUILDER_FEE_TENTHS_BPS;
      checks.push({ name: 'builder_fee_approved', ok, detail: `approved max ${max} (tenths bp), configured ${ctx.env.HL_BUILDER_FEE_TENTHS_BPS}${ok ? '' : ' — orders would be rejected; approve the builder in the Invo app or set HL_BUILDER_FEE_TENTHS_BPS=0'}` });
    } catch (e) { checks.push({ name: 'builder_fee_approved', ok: false, detail: (e as Error).message }); }
  }
  checks.push({ name: 'agent_key', ok: true, detail: `agent ${live.agentAddress.slice(0, 8)}… signs for wallet ${live.walletAddress.slice(0, 8)}… (validity is confirmed by the first order; expired agent keys are rejected by Hyperliquid)` });
  return { ok: checks.every(c => c.ok), checks };
}
