import 'dotenv/config';
import { z } from 'zod';

/**
 * Process-level configuration. Everything that is safe to change at runtime lives
 * in the `settings` table instead (editable from the dashboard).
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  /** 32-byte key, hex (64 chars) or base64, used to encrypt stored credentials. */
  MASTER_KEY: z.string().min(32, 'MASTER_KEY is required (run: openssl rand -hex 32)'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  API_PORT: z.coerce.number().int().default(4000),
  API_HOST: z.string().default('0.0.0.0'),
  /** Public origin of the dashboard (used for cookie flags + CORS-free same-origin checks). */
  PUBLIC_ORIGIN: z.string().default('http://localhost:3000'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 90).default(24 * 7),
  ADMIN_USERNAME: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  /** Hyperliquid network used for LIVE mode. Paper mode always uses mainnet public market data. */
  HL_NETWORK: z.enum(['mainnet', 'testnet']).default('mainnet'),
  /** Builder fee: address + fee in tenths of a basis point (35 = 3.5 bp = 0.035%). Empty address disables. */
  HL_BUILDER_ADDRESS: z.string().default('0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81'),
  HL_BUILDER_FEE_TENTHS_BPS: z.coerce.number().int().min(0).max(100).default(35),
  INVO_API_BASE: z.string().default('https://api.invoapp.com'),
  /** Sent to Invo as x-app-version / x-app-release / x-app-build-number, as Invo's web app does
   *  (app.invoapp.com: the version in main.dart.js, release and build from its version.json). */
  INVO_APP_VERSION: z.string().default('0.0.96'),
  INVO_APP_RELEASE: z.string().default('1.1.10'),
  INVO_APP_BUILD_NUMBER: z.string().default('94'),
  /** Optional bootstrap of credentials from env (they are copied encrypted into the DB on first start). */
  INVO_REFRESH_TOKEN: z.string().optional(),
  HL_AGENT_KEY: z.string().optional(),
  WALLET_ADDRESS: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  /** Worker heartbeat considered stale after this many seconds (API health). */
  WORKER_STALE_SEC: z.coerce.number().int().default(60),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | null = null;

export function loadEnv(overrides: Partial<Record<keyof Env, unknown>> = {}): Env {
  if (cached && Object.keys(overrides).length === 0) return cached;
  const parsed = EnvSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const msg = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${msg}`);
  }
  cached = parsed.data;
  return cached;
}

export function resetEnvCache() {
  cached = null;
}
