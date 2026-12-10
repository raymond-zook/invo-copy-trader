import type { Ctx } from '../core/context.js';
import { TraderService } from './service.js';

export const INVO_IMPORT_STATE = 'last_invo_import_at';
export const INVO_PORTFOLIO_IMPORT_STATE = 'last_invo_portfolio_import_at';

/**
 * When "auto-import traders you follow on Invo" is on, follows them here every
 * invoImportIntervalMinutes (see TraderService.importInvoFollows for who is skipped).
 */
export async function autoImportInvoFollows(ctx: Ctx, force = false) {
  const d = (await ctx.settings.getAll()).discovery;
  if (!d.autoImportInvoFollows || !ctx.invo) return null;
  const last = await ctx.state.get<string>(INVO_IMPORT_STATE);
  const now = ctx.now();
  if (!force && last && now.getTime() - new Date(last).getTime() < d.invoImportIntervalMinutes * 60_000) return null;
  await ctx.state.set(INVO_IMPORT_STATE, now.toISOString());
  return new TraderService(ctx).importInvoFollows('auto-import (Invo follows)');
}

/**
 * When "auto-import portfolios you watch on Invo" is on, follows them here every
 * invoImportIntervalMinutes (see TraderService.importInvoWatchedPortfolios for who is skipped).
 */
export async function autoImportInvoPortfolios(ctx: Ctx, force = false) {
  const d = (await ctx.settings.getAll()).discovery;
  if (!d.autoImportInvoPortfolios || !ctx.invo) return null;
  const last = await ctx.state.get<string>(INVO_PORTFOLIO_IMPORT_STATE);
  const now = ctx.now();
  if (!force && last && now.getTime() - new Date(last).getTime() < d.invoImportIntervalMinutes * 60_000) return null;
  await ctx.state.set(INVO_PORTFOLIO_IMPORT_STATE, now.toISOString());
  return new TraderService(ctx).importInvoWatchedPortfolios('auto-import (Invo watched portfolios)');
}
