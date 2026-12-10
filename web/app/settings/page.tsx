'use client';
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Shell } from '@/components/shell';
import { Badge, Button, Card, ErrorBox, Field, Modal, Status, Tabs, inputCls, useAction, useConfirm, useToast } from '@/components/ui';
import { useApi, useDraft } from '@/lib/hooks';
import { ago, api, fmtTime } from '@/lib/api';
import { TieredSizing } from '@/components/tiered-sizing';
import { fmtClock, formatterFor, setDisplayPrefs, zoneSuffix } from '@/lib/display';
import { utcMidnight, zoneLabel } from '@/lib/tz';

/** A hint about the bot's UTC day, with its start in the chosen display zone. */
const withZoneTime = (hint?: string) => (hint && zoneSuffix() ? hint.replace('00:00 UTC', `00:00 UTC (${fmtClock(utcMidnight())}${zoneSuffix()})`) : hint);
/** "20:00 UTC is 3:00 PM ET." for an hour setting kept in UTC */
function utcHourHint(h: unknown) {
  const n = Number(h);
  if (!Number.isInteger(n) || n < 0 || n > 23) return undefined;
  const t = utcMidnight() + n * 3600_000;
  return `${String(n).padStart(2, '0')}:00 UTC is ${fmtClock(t)}${zoneSuffix() || ' on this device'}.`;
}

type F =
  | { k: string; label: string; type: 'number'; min?: number; max?: number; int?: boolean; nullable?: boolean; hint?: string; step?: string }
  | { k: string; label: string; type: 'bool'; hint?: string }
  | { k: string; label: string; type: 'select'; options: [string, string][]; hint?: string }
  | { k: string; label: string; type: 'list'; hint?: string };

/** Field specs mirror server/src/settings/schema.ts (the backend re-validates everything). */
const SPECS: Record<string, { title: string; fields: F[] }> = {
  trading: {
    title: 'Trading & copy sizing',
    fields: [
      { k: 'sizingMode', label: 'Copy sizing mode', type: 'select', options: [['tiered', 'Tiered by open positions and win rate (see card above)'], ['fixed_usd', 'Fixed USD per position'], ['pct_account', '% of account equity'], ['multiplier', 'Multiplier of source size'], ['proportional', 'Proportional to source equity allocation']], hint: 'Multiplier and proportional need source data; when Invo does not provide it the trade is rejected, never guessed.' },
      { k: 'fixedUsd', label: 'Fixed USD notional', type: 'number', min: 0.01, hint: 'Notional (size × price), not margin.' },
      { k: 'pctAccount', label: '% of account equity (notional)', type: 'number', min: 0.01, max: 1000 },
      { k: 'multiplier', label: 'Size multiplier', type: 'number', min: 0.0001, max: 1000 },
      { k: 'proportionalPct', label: 'Proportional scale %', type: 'number', min: 0.01, max: 1000 },
      { k: 'maxPositionUsd', label: 'Max position size (USD)', type: 'number', min: 1 },
      { k: 'sizeOverCapPolicy', label: 'When size exceeds max', type: 'select', options: [['reject', 'Reject the trade'], ['cap', 'Cap to max (logged deviation)']] },
      { k: 'maxOpenPositions', label: 'Max simultaneous positions', type: 'number', min: 1, max: 200, int: true },
      { k: 'maxLeverage', label: 'Max leverage', type: 'number', min: 1, max: 100, int: true },
      { k: 'leverageMode', label: 'Leverage', type: 'select', options: [['copy', "Copy trader's leverage"], ['fixed', 'Fixed leverage']], hint: 'Leverage changes margin and liquidation distance, not position size.' },
      { k: 'fixedLeverage', label: 'Fixed leverage', type: 'number', min: 1, max: 100, int: true },
      { k: 'leverageOverCapPolicy', label: 'Source leverage above max', type: 'select', options: [['reject', 'Reject the trade'], ['cap', 'Use max leverage (logged)']] },
      { k: 'leverageMismatchPolicy', label: 'Existing position uses other leverage', type: 'select', options: [['use_existing', 'Use existing (logged)'], ['reject', 'Reject']] },
      { k: 'coinLeverageCapPct', label: "Max share of a coin's max leverage (%)", type: 'number', min: 1, max: 100, nullable: true, hint: "Empty = off. At 50%, UMA (3x max on Hyperliquid) is copied at 1x and a 10x-max coin at 5x. A copy at a coin's max leverage is liquidated after about half the move its leverage suggests." },
      { k: 'coinLeverageCapPolicy', label: 'Trade above that share', type: 'select', options: [['lower', 'Copy at the lower leverage (same size, more margin)'], ['skip', 'Skip the trade']] },
      { k: 'marginMode', label: 'Margin mode', type: 'select', options: [['isolated', 'Isolated'], ['cross', 'Cross']] },
      { k: 'allowedAssets', label: 'Allowed assets (empty = all)', type: 'list' },
      { k: 'blockedAssets', label: 'Blocked assets', type: 'list' },
      { k: 'copyIncreases', label: 'Copy position increases', type: 'bool' },
      { k: 'copyReductions', label: 'Copy partial reductions', type: 'bool' },
      { k: 'paperInitialBalance', label: 'Paper account starting balance', type: 'number', min: 1 },
    ],
  },
  risk: {
    title: 'Risk limits',
    fields: [
      { k: 'maxDailyLossUsd', label: 'Max daily loss (USD)', type: 'number', min: 0.01, nullable: true, hint: 'Realised (net of fees) since 00:00 UTC + current unrealised. Pauses new entries.' },
      { k: 'maxDrawdownPct', label: 'Max drawdown from peak %', type: 'number', min: 0.1, max: 100, nullable: true },
      { k: 'maxTotalExposureUsd', label: 'Max total exposure (USD)', type: 'number', min: 1 },
      { k: 'maxExposurePerAssetUsd', label: 'Max exposure per asset (USD)', type: 'number', min: 1 },
      { k: 'maxExposurePerTraderUsd', label: 'Max exposure per trader (USD)', type: 'number', min: 1 },
      { k: 'traderLimitPolicy', label: 'When a trade would pass the per-trader limit', type: 'select', options: [['cap', 'Shrink it so the trader totals the limit'], ['reject', 'Reject the trade']], hint: 'Applies to new positions and adds. A trader\'s own limit (trader page) counts. With less than the minimum trade left, the trade is rejected.' },
      { k: 'traderLimitByWinRate', label: 'Vary the per-trader limit by win rate', type: 'bool', hint: 'Off (default): every trader uses “Max exposure per trader”. On: the two amounts below, by the trader\'s Invo win rate; traders with no closed trades get the lower one. A trader\'s own limit (trader page) still wins.' },
      { k: 'traderLimitWinRatePct', label: 'Win-rate threshold for that limit (%)', type: 'number', min: 0, max: 100 },
      { k: 'traderLimitHighUsd', label: 'Per-trader limit at or above the threshold (USD)', type: 'number', min: 1 },
      { k: 'traderLimitLowUsd', label: 'Per-trader limit below the threshold (USD)', type: 'number', min: 1 },
      { k: 'maxOpenCopiesPerTrader', label: 'Max open copies per trader', type: 'number', min: 1, max: 200, int: true, nullable: true, hint: 'Empty (default) = no limit. New positions from a trader who already has this many copies open are rejected; adds and closes are not affected. A trader\'s own number (trader page) applies even when this is empty.' },
      { k: 'maxSignalAgeSec', label: 'Reject entries older than (seconds)', type: 'number', min: 5, max: 86400, int: true, hint: 'Exits are always honoured regardless of age.' },
      { k: 'minFreeMarginUsd', label: 'Keep free margin (USD)', type: 'number', min: 0 },
      { k: 'apiFailurePauseThreshold', label: 'Pause after N consecutive API failures', type: 'number', min: 1, max: 100, int: true },
      { k: 'emergencyBehavior', label: 'Emergency stop behaviour', type: 'select', options: [['close_all', 'Close all copied positions'], ['halt_only', 'Halt everything, close nothing']] },
    ],
  },
  execution: {
    title: 'Execution',
    fields: [
      { k: 'orderType', label: 'Order type', type: 'select', options: [['market_ioc', 'Market (IOC at mid ± slippage)'], ['limit_ioc_source', 'Limit at source entry ± slippage (IOC)']] },
      { k: 'maxSlippagePct', label: 'Max slippage %', type: 'number', min: 0.01, max: 10, step: '0.01' },
      { k: 'executionTimeoutSec', label: 'Order status timeout (s)', type: 'number', min: 3, max: 120, int: true },
      { k: 'maxRetries', label: 'Retries for unfilled remainder', type: 'number', min: 0, max: 10, int: true, hint: 'Only after the previous attempt is confirmed finished. Never blind.' },
      { k: 'retryDelayMs', label: 'Retry delay (ms)', type: 'number', min: 100, max: 60000, int: true },
      { k: 'minTradeUsd', label: 'Minimum trade size (USD)', type: 'number', min: 10 },
      { k: 'feedPollIntervalSec', label: 'Invo feed poll interval (s)', type: 'number', min: 2, max: 300, int: true },
      { k: 'syncIntervalSec', label: 'Position reconciliation interval (s)', type: 'number', min: 5, max: 3600, int: true },
      { k: 'sourceExitCheckIntervalSec', label: 'Source exit check interval (s)', type: 'number', min: 10, max: 3600, int: true },
      { k: 'unpostedTradeCheckIntervalSec', label: 'Unposted-trade check interval (s)', type: 'number', min: 30, max: 3600, int: true },
      { k: 'portfolioWatchIntervalSec', label: 'Followed-portfolio read interval (s)', type: 'number', min: 5, max: 600, int: true },
      { k: 'reconcileTolerancePct', label: 'Reconciliation tolerance %', type: 'number', min: 0, max: 50 },
      { k: 'invoRecordPositions', label: 'Report copies to Invo and pay Invo\'s fee (live)', type: 'bool', hint: 'On: each copy shows in your Invo portfolio, and orders carry Invo\'s 0.035% builder fee. Off: nothing is reported to Invo and no Invo fee is added. Telegram alerts and automatic closes work either way.' },
    ],
  },
  discovery: {
    title: 'Traders & discovery',
    fields: [
      { k: 'autoImportInvoFollows', label: 'Auto-import traders you follow on Invo', type: 'bool', hint: 'Off by default. On: everyone your Invo account follows is followed here automatically, and their new trades are copied. Blacklisted traders and traders you unfollowed here are never re-followed.' },
      { k: 'autoImportInvoPortfolios', label: 'Auto-import portfolios you watch on Invo', type: 'bool', hint: 'Off by default. On: every portfolio your Invo account watches is followed here, live portfolios included, and its new trades are copied (trades already open in it are not). Its owner is followed too if needed, with only their followed portfolios copied. Blacklisted traders, and portfolios or traders you unfollowed here, are skipped.' },
      { k: 'invoImportIntervalMinutes', label: 'Check your Invo follows and watched portfolios every (minutes)', type: 'number', min: 5, max: 1440, int: true },
      { k: 'neverUnfollowOnInvo', label: 'Never unfollow on Invo', type: 'bool', hint: 'Off (default): unfollowing a trader or portfolio here also unfollows it on Invo (once its copies have closed). On: your Invo follows are left in place.' },
      { k: 'autoDiscover', label: 'Run discovery automatically', type: 'bool' },
      { k: 'intervalMinutes', label: 'Discovery every (minutes)', type: 'number', min: 15, max: 10080, int: true },
      { k: 'autoFollow', label: 'Automatically follow qualifying traders', type: 'bool', hint: 'Never follows blacklisted traders or traders you unfollowed.' },
      { k: 'maxFollowed', label: 'Max followed traders', type: 'number', min: 1, max: 200, int: true },
      { k: 'minClosedPositions', label: 'Min closed positions', type: 'number', min: 0, int: true },
      { k: 'minDaysActive', label: 'Min days active', type: 'number', min: 0, int: true },
      { k: 'minWinRate', label: 'Min win rate %', type: 'number', min: 0, max: 100 },
      { k: 'minPercentReturn', label: 'Min % return', type: 'number' },
      { k: 'minWinLossRatio', label: 'Min win/loss ratio', type: 'number', min: 0 },
      { k: 'maxLosses', label: 'Max losing trades', type: 'number', min: 0, int: true, nullable: true },
      { k: 'maxDrawdownPct', label: 'Max drawdown % (fails if Invo has no data)', type: 'number', min: 0, max: 100, nullable: true },
      { k: 'excludeLiquidated', label: 'Exclude traders ever liquidated', type: 'bool' },
      { k: 'feedPagesToScan', label: 'Trending feed pages to scan', type: 'number', min: 0, max: 20, int: true },
    ],
  },
};

function validate(f: F, v: any): string | null {
  if (f.type !== 'number') return null;
  if (v === null || v === '' || v === undefined) return f.nullable ? null : 'required';
  const n = Number(v);
  if (!Number.isFinite(n)) return 'must be a number';
  if (f.int && !Number.isInteger(n)) return 'must be a whole number';
  if (f.min !== undefined && n < f.min) return `min ${f.min}`;
  if (f.max !== undefined && n > f.max) return `max ${f.max}`;
  return null;
}

function SectionForm({ section, values, onSaved, toast }: { section: string; values: any; onSaved: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const spec = SPECS[section];
  const [v, setV, saved] = useDraft<any>(values);
  const [busy, setBusy] = useState(false);
  const errors = Object.fromEntries(spec.fields.map(f => [f.k, validate(f, v[f.k])]));
  const dirty = JSON.stringify(v) !== JSON.stringify(values);
  const save = async () => {
    if (Object.values(errors).some(Boolean)) { toast('Fix the highlighted fields', 'err'); return; }
    const patch: any = {};
    for (const f of spec.fields) {
      const x = v[f.k];
      patch[f.k] = f.type === 'number' ? (x === '' || x === null ? null : Number(x)) : x;
    }
    const sent = v;
    setBusy(true);
    try { await api(`/settings/${section}`, { method: 'PUT', body: patch }); saved(sent); toast('Saved'); onSaved(); } catch (e) { toast((e as Error).message, 'err'); } finally { setBusy(false); }
  };
  return (
    <Card title={spec.title} action={<Button variant="primary" disabled={!dirty} busy={busy} onClick={save}>Save</Button>}>
      <div className="grid gap-4 sm:grid-cols-2">
        {spec.fields.map(f => (
          <Field key={f.k} label={f.label} hint={withZoneTime(f.hint)} error={errors[f.k]}>
            {f.type === 'number' && <input className={inputCls} inputMode="decimal" step={f.step} value={v[f.k] ?? ''} placeholder={f.nullable ? 'no limit' : ''} onChange={e => setV({ ...v, [f.k]: e.target.value })} />}
            {f.type === 'bool' && <label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={!!v[f.k]} onChange={e => setV({ ...v, [f.k]: e.target.checked })} /><span className="text-sm">{v[f.k] ? 'On' : 'Off'}</span></label>}
            {f.type === 'select' && <select className={inputCls} value={v[f.k]} onChange={e => setV({ ...v, [f.k]: e.target.value })}>{f.options.map(([o, l]) => <option key={o} value={o}>{l}</option>)}</select>}
            {f.type === 'list' && <input className={inputCls} value={(v[f.k] ?? []).join(', ')} placeholder="e.g. BTC, ETH, SOL" onChange={e => setV({ ...v, [f.k]: e.target.value.split(',').map((s: string) => s.trim()).filter(Boolean) })} />}
          </Field>
        ))}
      </div>
    </Card>
  );
}

function ModeCard({ trading, reload, toast }: { trading: any; reload: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const pf = useApi<any>(null);
  const { busy, run } = useAction(toast);
  const goLive = async () => {
    await run('live', () => api('/settings/trading', { method: 'PUT', body: { mode: 'live', liveConfirmed: true } }), 'Live mode enabled — press Start trading on the Overview');
    setOpen(false); setTyped(''); reload();
  };
  return (
    <Card title="Trading mode">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2"><Badge color={trading.mode === 'live' ? 'red' : 'blue'}>{trading.mode === 'live' ? 'LIVE — real funds' : 'PAPER — simulated fills, real prices'}</Badge></div>
        <div className="flex gap-2">
          <Button busy={busy === 'pf'} onClick={async () => { const r: any = await run('pf', () => api('/control/preflight', { method: 'POST' })); if (r) pf.setData(r.result); }}>Run live preflight</Button>
          {trading.mode === 'paper'
            ? <Button variant="danger" onClick={() => setOpen(true)}>Switch to LIVE…</Button>
            : <Button onClick={() => run('paper', () => api('/settings/trading', { method: 'PUT', body: { mode: 'paper', liveConfirmed: false } }), 'Switched to paper').then(reload)}>Switch to paper</Button>}
        </div>
      </div>
      {pf.data && <div className="mt-3 space-y-1">{pf.data.checks.map((c: any) => <div key={c.name} className="flex justify-between gap-2 text-xs"><span>{c.name}</span><span className={c.ok ? 'text-up' : 'text-down'}>{c.detail}</span></div>)}</div>}
      <Modal open={open} title="Enable LIVE trading" onClose={() => setOpen(false)}>
        <div className="space-y-2 text-sm text-muted">
          <p>Orders will be sent to Hyperliquid with real funds using your agent key. Copy trading can lose money, including your entire balance. Risk limits do <b>not</b> guarantee against losses or liquidation.</p>
          <p>Before continuing: run the live preflight, review risk limits, and test the full lifecycle in paper mode.</p>
          <p>Existing paper positions keep being managed in paper mode.</p>
          <Field label='Type LIVE to confirm'><input className={inputCls} value={typed} onChange={e => setTyped(e.target.value)} /></Field>
        </div>
        <div className="mt-4 flex justify-end gap-2"><Button onClick={() => setOpen(false)}>Cancel</Button><Button variant="danger" disabled={typed !== 'LIVE'} busy={busy === 'live'} onClick={goLive}>Enable live trading</Button></div>
      </Modal>
    </Card>
  );
}

const CRED_LABEL: Record<string, { label: string; hint: string; secret: boolean }> = {
  invo_refresh_token: { label: 'Invo refresh token', hint: 'JWT from app.invoapp.com (see docs/CREDENTIALS.md). ~350-day validity; you will be alerted before/at expiry.', secret: true },
  hl_agent_key: { label: 'Hyperliquid agent private key', hint: 'The API/agent wallet key authorised for your account (not your main wallet key). ~90-day validity.', secret: true },
  hl_wallet_address: { label: 'Hyperliquid wallet address', hint: 'Your master account address (public).', secret: false },
  telegram_bot_token: { label: 'Telegram bot token', hint: 'From @BotFather.', secret: true },
  telegram_chat_id: { label: 'Telegram chat ID', hint: 'Your chat/user id with the bot.', secret: false },
};

function Connections({ toast }: { toast: (m: string, k?: 'ok' | 'err') => void }) {
  const { data, reload, error } = useApi<any[]>('/credentials');
  const [vals, setVals] = useState<Record<string, string>>({});
  const { busy, run } = useAction(toast);
  const { confirm, dialog } = useConfirm();
  return (
    <Card title="Connections (stored encrypted; never shown again)">
      {dialog}
      <ErrorBox error={error} />
      <div className="space-y-4">
        {data?.map(c => {
          const meta = CRED_LABEL[c.kind];
          return (
            <div key={c.kind} className="border-t border-line pt-3 first:border-0 first:pt-0">
              <div className="mb-1 flex flex-wrap items-center gap-2 text-sm font-medium">{meta.label}
                {c.configured ? <Status s={c.status} /> : <Badge>not set</Badge>}
                {c.expiresAt && <span className="text-xs text-muted">expires {fmtTime(c.expiresAt)}</span>}
                {c.fingerprint && <span className="num text-xs text-muted">#{c.fingerprint}</span>}
                {c.publicValue && <span className="num text-xs text-muted break-all">{c.publicValue}</span>}
              </div>
              {c.lastError && <p className="mb-1 text-xs text-down">{c.lastError}</p>}
              <form className="flex gap-2" onSubmit={async e => { e.preventDefault(); const r: any = await run(c.kind, () => api(`/credentials/${c.kind}`, { method: 'PUT', body: { value: vals[c.kind] } })); if (r) { const probs = r.reload?.result?.problems ?? []; toast(probs.length ? `Saved. Check: ${probs.join('; ')}` : 'Saved and verified', probs.length ? 'err' : 'ok'); setVals({ ...vals, [c.kind]: '' }); void reload(); } }}>
                <input className={inputCls} type={meta.secret ? 'password' : 'text'} autoComplete="off" placeholder={c.configured ? 'replace…' : 'paste value'} value={vals[c.kind] ?? ''} onChange={e => setVals({ ...vals, [c.kind]: e.target.value })} />
                <Button type="submit" variant="primary" disabled={!vals[c.kind]} busy={busy === c.kind}>Save</Button>
                {c.configured && <Button variant="ghost" onClick={async () => { if (await confirm('Remove credential', `Remove ${meta.label}?`, { danger: true })) await run(`d${c.kind}`, () => api(`/credentials/${c.kind}`, { method: 'DELETE' }), 'Removed').then(reload); }}>Remove</Button>}
              </form>
              <p className="mt-1 text-[11px] text-muted">{meta.hint}</p>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function Notifications({ values, reload, toast }: { values: any; reload: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const [v, setV, saved] = useDraft<any>(values);
  const { busy, run } = useAction(toast);
  const EV: Record<string, string> = { trader_followed: 'New followed trader', source_signal: 'Every source signal (noisy)', trade_copied: 'Successful copy', trade_rejected: 'Rejected trade', execution_failed: 'Failed execution', position_closed: 'Position closed (with its return)', liquidation_warning: 'Copy near its liquidation price', daily_summary: 'Daily summary', loss_threshold: 'Loss / drawdown limit hit', api_failure: 'API failures', auth_expired: 'Authentication expired', worker_crash: 'Worker crash / restart', emergency_stop: 'Emergency stop', reconcile_mismatch: 'Position mismatch', unposted_trade: 'Trade opened without a post in a portfolio you don\'t follow (not copied)' };
  return (
    <Card title="Telegram notifications" action={<div className="flex gap-2"><Button busy={busy === 't'} onClick={() => run('t', () => api('/notifications/test', { method: 'POST' }), 'Test message sent')}>Send test</Button><Button variant="primary" busy={busy === 's'} onClick={() => run('s', async () => { const sent = v; await api('/settings/notifications', { method: 'PUT', body: sent }); saved(sent); }, 'Saved').then(reload)}>Save</Button></div>}>
      <label className="mb-3 flex items-center gap-2 text-sm"><input type="checkbox" checked={v.telegramEnabled} onChange={e => setV({ ...v, telegramEnabled: e.target.checked })} />Enable Telegram (configure bot token + chat ID under Connections)</label>
      <div className="grid gap-2 sm:grid-cols-2">
        {Object.entries(EV).map(([k, l]) => <label key={k} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={v.events?.[k] !== false} onChange={e => setV({ ...v, events: { ...v.events, [k]: e.target.checked } })} />{l}</label>)}
      </div>
      <div className="mt-3 grid max-w-2xl gap-3 sm:grid-cols-2">
        <Field label="Daily summary hour (UTC)" hint={utcHourHint(v.dailySummaryHourUtc)}><input className={inputCls} inputMode="numeric" value={v.dailySummaryHourUtc} onChange={e => setV({ ...v, dailySummaryHourUtc: Number(e.target.value) })} /></Field>
        <Field label="Liquidation warning distance (%)" hint="Alert when a copy's price is within this % of its liquidation price, and again within a third of it.">
          <input className={inputCls} inputMode="decimal" value={v.liquidationWarningPct ?? 3} onChange={e => setV({ ...v, liquidationWarningPct: Number(e.target.value) })} />
        </Field>
      </div>
    </Card>
  );
}

function Display({ values, reload, toast }: { values: any; reload: () => void; toast: (m: string, k?: 'ok' | 'err') => void }) {
  const [v, setV, saved] = useDraft<any>(values);
  const { busy, run } = useAction(toast);
  const preview = `${formatterFor('preview', { dateStyle: 'medium', timeStyle: 'short' }, v).format(Date.now())}${zoneLabel(v) ? ` ${zoneLabel(v)}` : ''}`;
  return (
    <Card title="Display" action={<Button variant="primary" busy={busy === 's'} onClick={() => run('s', async () => { const sent = v; await api('/settings/display', { method: 'PUT', body: sent }); saved(sent); setDisplayPrefs(sent); }, 'Saved').then(reload)}>Save</Button>}>
      <p className="mb-3 text-sm text-muted">How this dashboard shows times, on every device you sign in from. Display only: the bot itself keeps working in UTC (the daily loss limit, the daily summary hour, Telegram messages).</p>
      <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
        <Field label="Time zone">
          <select className={inputCls} value={v.timeZone} onChange={e => setV({ ...v, timeZone: e.target.value })}>
            <option value="local">This device&apos;s time zone</option>
            <option value="America/New_York">Eastern time (New York, EST/EDT)</option>
          </select>
        </Field>
        <Field label="Clock">
          <select className={inputCls} value={v.clock} onChange={e => setV({ ...v, clock: e.target.value })}>
            <option value="auto">Device default</option>
            <option value="12h">12-hour with AM/PM</option>
            <option value="24h">24-hour</option>
          </select>
        </Field>
      </div>
      <p className="mt-3 text-sm"><span className="text-muted">Now: </span>{preview}</p>
    </Card>
  );
}

function Account({ toast }: { toast: (m: string, k?: 'ok' | 'err') => void }) {
  const [cur, setCur] = useState(''); const [next, setNext] = useState('');
  const { busy, run } = useAction(toast);
  const { confirm, dialog } = useConfirm();
  const [bal, setBal] = useState('1000');
  return (
    <>
      {dialog}
      <Card title="Change password">
        <form className="grid gap-3 sm:grid-cols-3" onSubmit={async e => { e.preventDefault(); const r = await run('pw', () => api('/auth/password', { method: 'POST', body: { current: cur, next } }), 'Password changed — sign in again'); if (r) window.location.href = '/login/'; }}>
          <Field label="Current"><input className={inputCls} type="password" value={cur} onChange={e => setCur(e.target.value)} autoComplete="current-password" /></Field>
          <Field label="New (min 12)" error={next && next.length < 12 ? 'too short' : null}><input className={inputCls} type="password" value={next} onChange={e => setNext(e.target.value)} autoComplete="new-password" /></Field>
          <div className="pt-5"><Button type="submit" variant="primary" busy={busy === 'pw'} disabled={next.length < 12}>Change</Button></div>
        </form>
      </Card>
      <Card title="Paper account">
        <div className="flex items-end gap-2">
          <div className="max-w-48"><Field label="Reset balance to"><input className={inputCls} inputMode="decimal" value={bal} onChange={e => setBal(e.target.value)} /></Field></div>
          <Button variant="warn" busy={busy === 'pr'} onClick={async () => { if (await confirm('Reset paper account', 'Requires no open paper positions. History is kept.')) await run('pr', () => api('/paper/reset', { method: 'POST', body: { balance: Number(bal), confirm: true } }), 'Paper account reset'); }}>Reset</Button>
          <Button busy={busy === 'dd'} onClick={() => run('dd', () => api('/control/reset-drawdown', { method: 'POST' }), 'Drawdown peak reset (e.g. after a withdrawal)')}>Reset drawdown peak</Button>
        </div>
      </Card>
    </>
  );
}

function SystemLog() {
  const ev = useApi<any>('/system/events?limit=100', { refreshMs: 15000 });
  const au = useApi<any[]>('/system/audit?limit=100');
  const nt = useApi<any[]>('/system/notifications');
  const [t, setT] = useState<'sys' | 'risk' | 'audit' | 'notif'>('sys');
  return (
    <Card title="Logs">
      <Tabs value={t} onChange={setT} items={[{ value: 'sys', label: 'System events' }, { value: 'risk', label: 'Risk events' }, { value: 'audit', label: 'Audit log' }, { value: 'notif', label: 'Notifications' }]} />
      <div className="max-h-[60vh] divide-y divide-line overflow-y-auto">
        {t === 'sys' && ev.data?.system.map((e: any) => <div key={e.id} className="py-1.5 text-xs"><div className="flex items-center gap-2"><Status s={e.severity} /><span className="text-muted">{ago(e.created_at)} · {e.kind}</span></div><div className="mt-0.5">{e.message}</div></div>)}
        {t === 'risk' && ev.data?.risk.map((e: any) => <div key={e.id} className="py-1.5 text-xs"><div className="flex items-center gap-2"><Status s={e.severity} /><span className="text-muted">{ago(e.created_at)} · {e.kind}</span></div><div className="mt-0.5">{e.message}</div></div>)}
        {t === 'audit' && au.data?.map((e: any) => <div key={e.id} className="py-1.5 text-xs"><span className="text-muted">{fmtTime(e.created_at)} · {e.actor}</span> <b>{e.action}</b> {e.target ?? ''}</div>)}
        {t === 'notif' && nt.data?.map((e: any) => <div key={e.id} className="py-1.5 text-xs"><div className="flex items-center gap-2"><Status s={e.status} /><span className="text-muted">{ago(e.created_at)} · {e.kind}</span></div><div className="mt-0.5 whitespace-pre-wrap">{e.message}</div></div>)}
      </div>
    </Card>
  );
}

function SettingsPage() {
  const initial = useSearchParams().get('tab') ?? 'trading';
  const [tab, setTab] = useState<string>(initial);
  const { data, error, reload } = useApi<any>('/settings');
  const { toast, toastEl } = useToast();
  return (
    <Shell title="Settings">
      {toastEl}
      <Tabs value={tab} onChange={setTab} items={[
        { value: 'trading', label: 'Trading' }, { value: 'risk', label: 'Risk' }, { value: 'execution', label: 'Execution' }, { value: 'discovery', label: 'Discovery' },
        { value: 'notifications', label: 'Notifications' }, { value: 'connections', label: 'Connections' }, { value: 'account', label: 'Account' }, { value: 'display', label: 'Display' }, { value: 'system', label: 'System' },
      ]} />
      <ErrorBox error={error} />
      {data && tab === 'trading' && <><ModeCard trading={data.trading} reload={reload} toast={toast} /><TieredSizing trading={data.trading} reload={reload} toast={toast} /><SectionForm section="trading" values={data.trading} onSaved={reload} toast={toast} /></>}
      {data && ['risk', 'execution', 'discovery'].includes(tab) && <SectionForm section={tab} values={data[tab]} onSaved={reload} toast={toast} />}
      {data && tab === 'notifications' && <Notifications values={data.notifications} reload={reload} toast={toast} />}
      {tab === 'connections' && <Connections toast={toast} />}
      {tab === 'account' && <Account toast={toast} />}
      {data && tab === 'display' && <Display values={data.display} reload={reload} toast={toast} />}
      {tab === 'system' && <SystemLog />}
    </Shell>
  );
}

export default function Page() { return <Suspense><SettingsPage /></Suspense>; }
