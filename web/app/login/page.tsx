'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { Button, ErrorBox, Field, inputCls } from '@/components/ui';

export default function Login() {
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try { await api('/auth/login', { method: 'POST', body: { username: u, password: p } }); window.location.href = '/'; }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-2xl border border-line bg-panel p-6">
        <div className="text-xl font-bold">Copy<span className="text-accent">Trader</span></div>
        <p className="text-sm text-muted">Sign in to your dashboard.</p>
        <ErrorBox error={err} />
        <Field label="Username"><input className={inputCls} autoComplete="username" value={u} onChange={e => setU(e.target.value)} required /></Field>
        <Field label="Password"><input className={inputCls} type="password" autoComplete="current-password" value={p} onChange={e => setP(e.target.value)} required /></Field>
        <Button type="submit" variant="primary" className="w-full" busy={busy}>Sign in</Button>
      </form>
    </div>
  );
}
