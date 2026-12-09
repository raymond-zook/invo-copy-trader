'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { Button, Field, Modal, inputCls } from './ui';

const POLICIES = [
  { v: 'manage_until_close', t: 'Keep managing existing positions until the trader closes them (recommended)' },
  { v: 'close_immediately', t: 'Close all copied positions from this trader now (reduce-only)' },
  { v: 'manual_review', t: 'Stop automatic management and flag the positions for me to review' },
];

export function UnfollowDialog({ trader, mode, onDone, onClose, toast }: { trader: any; mode: 'unfollow' | 'blacklist'; onDone: () => void; onClose: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const [policy, setPolicy] = useState('manage_until_close');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      if (mode === 'unfollow') await api(`/traders/${trader.id}/unfollow`, { method: 'POST', body: { policy } });
      else await api(`/traders/${trader.id}/blacklist`, { method: 'POST', body: { policy, reason: reason || undefined } });
      toast(mode === 'unfollow' ? 'Unfollowed' : 'Blacklisted');
      onDone(); onClose();
    } catch (e) { toast((e as Error).message, 'err'); } finally { setBusy(false); }
  };
  return (
    <Modal open title={`${mode === 'unfollow' ? 'Unfollow' : 'Blacklist'} ${trader.username ?? trader.invo_user_id}`} onClose={onClose}>
      <p className="mb-3 text-sm text-muted">{trader.open_copies ?? 0} copied position(s) are open. What should happen to them?</p>
      <div className="space-y-2">
        {POLICIES.map(p => (
          <label key={p.v} className="flex cursor-pointer gap-3 rounded-lg border border-line p-3 text-sm has-[:checked]:border-accent">
            <input type="radio" name="policy" checked={policy === p.v} onChange={() => setPolicy(p.v)} />
            <span>{p.t}</span>
          </label>
        ))}
      </div>
      {mode === 'blacklist' && <div className="mt-3"><Field label="Reason (optional)"><input className={inputCls} value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field></div>}
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant={policy === 'close_immediately' || mode === 'blacklist' ? 'danger' : 'primary'} busy={busy} onClick={submit}>{mode === 'unfollow' ? 'Unfollow' : 'Blacklist'}</Button>
      </div>
    </Modal>
  );
}
