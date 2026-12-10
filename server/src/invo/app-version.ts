import type { Ctx } from '../core/context.js';
import { errMsg } from '../lib/util.js';

export const APP_VERSION_STATE = 'invo_app_version_check';
const CHECK_EVERY_MS = 24 * 3600_000;

export type AppVersionStatus = 'ok' | 'recommended' | 'required';
export interface AppVersionCheck {
  at: string;
  version: string;
  /** this check's answer; 'error' when Invo could not be asked */
  status: AppVersionStatus | 'error';
  error: string | null;
  /** the last answer you were told about (alerts go out only when the answer changes) */
  notified: AppVersionStatus;
}

/**
 * Once a day, and right away when the configured version changes, ask Invo what its own app asks at
 * start: must this app version upgrade? The bot identifies itself to Invo with that version, so an
 * outdated one could stop Invo answering it. Alerts (Telegram + event log) when the answer becomes
 * "recommended" or "required", and once more when it is fine again. A failed check is retried
 * hourly and does not alert by itself (the feed loop already alerts when Invo is unreachable).
 */
export async function checkInvoAppVersion(ctx: Ctx, force = false): Promise<AppVersionCheck | null> {
  if (!ctx.invo) return null;
  const version = ctx.env.INVO_APP_VERSION;
  const prev = await ctx.state.get<AppVersionCheck>(APP_VERSION_STATE);
  const now = ctx.now();
  const due = force || !prev || prev.version !== version || prev.status === 'error'
    || now.getTime() - new Date(prev.at).getTime() >= CHECK_EVERY_MS;
  if (!due) return null;

  let status: AppVersionCheck['status'];
  let error: string | null = null;
  try {
    const r = await ctx.invo.appRequiresUpgrade(version);
    status = r.forceUpgrade ? 'required' : r.recommendUpgrade ? 'recommended' : 'ok';
  } catch (e) {
    status = 'error';
    error = errMsg(e).slice(0, 300);
  }
  const before: AppVersionStatus = prev?.notified ?? 'ok';
  const next: AppVersionCheck = { at: now.toISOString(), version, status, error, notified: status === 'error' ? before : status };
  await ctx.state.set(APP_VERSION_STATE, next);

  const fix = `The bot tells Invo it is app version ${version}; it needs the version Invo's current web app sends (INVO_APP_VERSION in the server's .env, then restart).`;
  if (status === 'error') {
    if (prev?.status !== 'error') await ctx.events.system('invo_app_version', 'warn', `Could not check whether Invo wants app version ${version} upgraded: ${error}`);
  } else if (status !== before) {
    if (status === 'required') {
      const msg = `⚠️ Invo now REQUIRES an app upgrade for version ${version}. Invo may stop answering the bot, so new trades could be missed. ${fix}`;
      await ctx.events.system('invo_app_version', 'error', msg);
      await ctx.events.notify('api_failure', msg);
    } else if (status === 'recommended') {
      const msg = `Invo recommends an app upgrade for version ${version} (not required yet). ${fix}`;
      await ctx.events.system('invo_app_version', 'warn', msg);
      await ctx.events.notify('api_failure', msg);
    } else {
      const msg = `✅ Invo no longer asks to upgrade app version ${version}.`;
      await ctx.events.system('invo_app_version', 'info', msg);
      await ctx.events.notify('api_failure', msg);
    }
  }
  return next;
}
