'use client';
import { Fragment, useState, type ReactNode } from 'react';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

export function Card({ title, action, children, className }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-xl border border-line bg-panel p-4', className)}>
      {(title || action) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="text-sm font-semibold tracking-wide text-muted uppercase">{title}</h2>}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'up' | 'down' | 'warn' | null }) {
  return (
    <div className="rounded-xl border border-line bg-panel p-3">
      <div className="text-xs text-muted">{label}</div>
      <div className={cx('num mt-1 text-lg font-semibold', tone === 'up' && 'text-up', tone === 'down' && 'text-down', tone === 'warn' && 'text-warn')}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}
    </div>
  );
}

export const pnlTone = (v: number | null | undefined) => (v === null || v === undefined || v === 0 ? null : v > 0 ? 'up' : 'down');

const BADGE: Record<string, string> = {
  green: 'bg-up/15 text-up border-up/30', red: 'bg-down/15 text-down border-down/30', amber: 'bg-warn/15 text-warn border-warn/30',
  blue: 'bg-accent/15 text-accent border-accent/30', gray: 'bg-white/5 text-muted border-line',
};
export function Badge({ children, color = 'gray' }: { children: ReactNode; color?: keyof typeof BADGE }) {
  return <span className={cx('inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap', BADGE[color])}>{children}</span>;
}

export function Side({ direction }: { direction: string | null }) {
  if (!direction) return <Badge>—</Badge>;
  return <Badge color={direction === 'long' ? 'green' : 'red'}>{direction.toUpperCase()}</Badge>;
}

const STATUS_COLOR: Record<string, keyof typeof BADGE> = {
  executed: 'green', filled: 'green', open: 'green', running: 'green', ok: 'green', done: 'green', recorded: 'green', valid: 'green', active: 'green', sent: 'green',
  rejected: 'gray', ignored: 'gray', closed: 'gray', skipped: 'gray', canceled: 'gray', suppressed: 'gray', unfollowed: 'gray', not_required: 'gray',
  failed: 'red', emergency_stop: 'red', critical: 'red', error: 'red', expired: 'red', invalid: 'red', mismatch: 'red', unknown: 'red',
  needs_review: 'amber', partially_executed: 'amber', partially_filled: 'amber', partial: 'amber', paused_entries: 'amber', warn: 'amber', closing: 'amber', opening: 'blue',
  processing: 'blue', detected: 'blue', accepted: 'blue', pending: 'blue', unverified: 'amber', id_unknown: 'amber',
};
export function Status({ s }: { s: string | null | undefined }) {
  if (!s) return <Badge>—</Badge>;
  return <Badge color={STATUS_COLOR[s] ?? 'gray'}>{s.replace(/_/g, ' ')}</Badge>;
}

export function Button({ children, onClick, variant = 'default', disabled, type = 'button', className, busy }: {
  children: ReactNode; onClick?: () => void; variant?: 'default' | 'primary' | 'danger' | 'ghost' | 'warn'; disabled?: boolean; type?: 'button' | 'submit'; className?: string; busy?: boolean;
}) {
  const v = {
    default: 'border-line bg-panel-2 hover:bg-white/10', primary: 'border-accent bg-accent text-white hover:bg-accent/85',
    danger: 'border-down bg-down text-white hover:bg-down/85', warn: 'border-warn/50 bg-warn/15 text-warn hover:bg-warn/25', ghost: 'border-transparent hover:bg-white/5',
  }[variant];
  return (
    <button type={type} onClick={onClick} disabled={disabled || busy}
      className={cx('inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg border px-3 text-sm font-medium transition disabled:opacity-50', v, className)}>
      {busy && <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />}
      {children}
    </button>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
      {children}
      {hint && !error && <span className="mt-1 block text-[11px] text-muted">{hint}</span>}
      {error && <span className="mt-1 block text-[11px] text-down">{error}</span>}
    </label>
  );
}

export const inputCls = 'w-full min-h-10 rounded-lg border border-line bg-bg px-3 text-sm outline-none focus:border-accent';

export function Modal({ open, title, children, onClose }: { open: boolean; title: string; children: ReactNode; onClose: () => void }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div className="max-h-[90vh] w-full overflow-y-auto rounded-t-2xl border border-line bg-panel p-5 sm:max-w-lg sm:rounded-2xl" onClick={e => e.stopPropagation()}>
        <h3 className="mb-3 text-base font-semibold">{title}</h3>
        {children}
      </div>
    </div>
  );
}

/** Confirmation dialog for any irreversible action. */
export function useConfirm() {
  const [state, setState] = useState<{ title: string; body: ReactNode; danger?: boolean; confirmLabel?: string; resolve: (v: boolean) => void } | null>(null);
  const confirm = (title: string, body: ReactNode, o: { danger?: boolean; confirmLabel?: string } = {}) =>
    new Promise<boolean>(resolve => setState({ title, body, ...o, resolve }));
  const close = (v: boolean) => { state?.resolve(v); setState(null); };
  const dialog = (
    <Modal open={!!state} title={state?.title ?? ''} onClose={() => close(false)}>
      <div className="mb-4 text-sm text-muted">{state?.body}</div>
      <div className="flex justify-end gap-2">
        <Button onClick={() => close(false)}>Cancel</Button>
        <Button variant={state?.danger ? 'danger' : 'primary'} onClick={() => close(true)}>{state?.confirmLabel ?? 'Confirm'}</Button>
      </div>
    </Modal>
  );
  return { confirm, dialog };
}

export function Toast({ msg, kind, onClose }: { msg: string | null; kind: 'ok' | 'err'; onClose: () => void }) {
  if (!msg) return null;
  return (
    <div className={cx('fixed left-1/2 z-50 w-[92vw] max-w-md -translate-x-1/2 rounded-lg border px-4 py-3 text-sm shadow-xl bottom-20 md:bottom-6',
      kind === 'ok' ? 'border-up/40 bg-[#0f2a22] text-up' : 'border-down/40 bg-[#2a1116] text-down')} onClick={onClose}>
      {msg}
    </div>
  );
}

export function useToast() {
  const [t, setT] = useState<{ msg: string | null; kind: 'ok' | 'err' }>({ msg: null, kind: 'ok' });
  const show = (msg: string, kind: 'ok' | 'err' = 'ok') => { setT({ msg, kind }); setTimeout(() => setT(x => (x.msg === msg ? { msg: null, kind } : x)), 6000); };
  return { toast: show, toastEl: <Toast msg={t.msg} kind={t.kind} onClose={() => setT({ msg: null, kind: 'ok' })} /> };
}

/** Wrap an async action with busy state + toast feedback. */
export function useAction(toast: (m: string, k?: 'ok' | 'err') => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>, okMsg?: string) => {
    setBusy(key);
    try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { toast((e as Error).message, 'err'); return undefined; } finally { setBusy(null); }
  };
  return { busy, run };
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-line p-6 text-center text-sm text-muted">{children}</div>;
}

export function ErrorBox({ error }: { error: string | null }) {
  if (!error) return null;
  return <div className="rounded-lg border border-down/40 bg-down/10 p-3 text-sm text-down">{error}</div>;
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode }[] }) {
  return (
    <div className="-mx-1 mb-4 flex gap-1 overflow-x-auto px-1">
      {items.map(i => (
        <button key={i.value} onClick={() => onChange(i.value)}
          className={cx('min-h-9 rounded-lg px-3 text-sm whitespace-nowrap', value === i.value ? 'bg-accent text-white' : 'bg-panel text-muted hover:text-text')}>
          {i.label}
        </button>
      ))}
    </div>
  );
}

export function KV({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
      {rows.map(([k, v], i) => (<Fragment key={i}><dt className="text-muted">{k}</dt><dd className="num text-right break-all">{v}</dd></Fragment>))}
    </dl>
  );
}
