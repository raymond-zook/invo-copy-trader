import type pg from 'pg';
import type { Env } from '../config/env.js';
import type { SettingsService } from '../settings/service.js';
import type { StateStore } from '../state/store.js';
import type { EventBus } from '../audit/events.js';
import type { CredentialStore } from '../crypto/credentials.js';
import type { ExchangeAdapter, TradingMode } from '../exchange/types.js';
import type { InvoClient } from '../invo/client.js';

/** Dependency container shared by all worker services (lets tests inject mocks). */
export interface Ctx {
  db: pg.Pool;
  env: Env;
  settings: SettingsService;
  state: StateStore;
  events: EventBus;
  creds: CredentialStore;
  exchanges: { paper: ExchangeAdapter; live: ExchangeAdapter | null };
  invo: InvoClient | null;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

export function exchangeFor(ctx: Ctx, mode: TradingMode): ExchangeAdapter {
  if (mode === 'paper') return ctx.exchanges.paper;
  if (!ctx.exchanges.live) throw new Error('Live exchange not configured (Hyperliquid agent key / wallet address missing)');
  return ctx.exchanges.live;
}

export function requireInvo(ctx: Ctx): InvoClient {
  if (!ctx.invo) throw new Error('Invo client not configured (refresh token missing)');
  return ctx.invo;
}
