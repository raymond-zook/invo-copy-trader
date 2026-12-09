import type { Ctx } from '../core/context.js';
import { activePositions } from '../positions/manager.js';
import { SignalProcessor } from '../signals/processor.js';

/**
 * EMERGENCY STOP (documented in docs/OPERATIONS.md):
 *  1. Trading state → emergency_stop immediately (no new entries/increases from this moment).
 *  2. behaviour 'close_all': every copied position (all modes) is closed with reduce-only orders
 *     using the safe-close procedure; failures are reported individually.
 *     behaviour 'halt_only': nothing is sent; automatic exits are also suspended. You manage
 *     positions yourself on Hyperliquid.
 *  3. Only an explicit "Resume" leaves emergency_stop.
 * Non-copied (manual) exchange positions are never touched.
 */
export async function emergencyStop(ctx: Ctx, actor: string, reason: string) {
  await ctx.state.setTradingState('emergency_stop', reason, actor);
  const behaviour = (await ctx.settings.getAll()).risk.emergencyBehavior;
  await ctx.events.system('emergency_stop', 'critical', `EMERGENCY STOP by ${actor}: ${reason} (behaviour: ${behaviour})`);
  const results: { positionId: string; coin: string; result: string }[] = [];
  if (behaviour === 'close_all') {
    const proc = new SignalProcessor(ctx);
    for (const p of await activePositions(ctx.db)) {
      if (p.size <= 0) continue;
      try {
        const r = await proc.exit(null, { ...p, status: 'open', management: 'auto' }, 'all', 'emergency_close');
        results.push({ positionId: p.id, coin: p.coin, result: r.message });
      } catch (e) {
        results.push({ positionId: p.id, coin: p.coin, result: `FAILED: ${(e as Error).message}` });
      }
    }
  }
  await ctx.events.notify('emergency_stop', `EMERGENCY STOP (${behaviour}) by ${actor}: ${reason}${results.length ? '\n' + results.map(r => `${r.coin}: ${r.result}`).join('\n') : ''}`);
  return { behaviour, results };
}
