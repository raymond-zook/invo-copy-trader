import { logger } from '../lib/logger.js';
import { errMsg } from '../lib/util.js';

export interface LoopSpec {
  name: string;
  /** seconds between runs (re-read every cycle so settings changes apply live) */
  interval: () => Promise<number> | number;
  run: () => Promise<unknown>;
  onError?: (e: unknown, consecutive: number) => Promise<void>;
}

export interface LoopStatus { name: string; lastRunAt: string | null; lastOkAt: string | null; lastError: string | null; consecutiveErrors: number }

/** Independent, self-healing loops: an error in one never stops the others; exponential backoff on repeated errors. */
export class LoopRunner {
  private stopping = false;
  private running = new Set<Promise<void>>();
  readonly status = new Map<string, LoopStatus>();
  private wakers = new Map<string, () => void>();

  start(spec: LoopSpec) {
    const st: LoopStatus = { name: spec.name, lastRunAt: null, lastOkAt: null, lastError: null, consecutiveErrors: 0 };
    this.status.set(spec.name, st);
    const p = (async () => {
      while (!this.stopping) {
        st.lastRunAt = new Date().toISOString();
        try {
          await spec.run();
          st.lastOkAt = new Date().toISOString();
          st.lastError = null;
          st.consecutiveErrors = 0;
        } catch (e) {
          st.consecutiveErrors++;
          st.lastError = errMsg(e);
          logger.warn({ loop: spec.name, err: st.lastError, n: st.consecutiveErrors }, 'loop error');
          try { await spec.onError?.(e, st.consecutiveErrors); } catch { /* ignore */ }
        }
        if (this.stopping) break;
        let secs = 5;
        try { secs = await spec.interval(); } catch { /* default */ }
        const backoff = st.consecutiveErrors > 0 ? Math.min(300, secs * 2 ** Math.min(st.consecutiveErrors - 1, 6)) : secs;
        await new Promise<void>(res => {
          const t = setTimeout(res, backoff * 1000);
          this.wakers.set(spec.name, () => { clearTimeout(t); res(); });
        });
      }
    })();
    this.running.add(p);
  }

  wake(name: string) { this.wakers.get(name)?.(); }

  async stop(timeoutMs = 25_000) {
    this.stopping = true;
    for (const w of this.wakers.values()) w();
    await Promise.race([Promise.allSettled([...this.running]), new Promise(r => setTimeout(r, timeoutMs))]);
  }
}
