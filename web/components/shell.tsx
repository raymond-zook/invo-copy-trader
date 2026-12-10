'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { useApi, useWsState } from '@/lib/hooks';
import { api } from '@/lib/api';
import { Badge, cx } from './ui';
import { setDisplayPrefs, useDisplayPrefs } from '@/lib/display';

const NAV = [
  { href: '/', label: 'Overview', icon: 'M3 12l9-9 9 9M5 10v10h14V10' },
  { href: '/traders/', label: 'Traders', icon: 'M16 11a4 4 0 10-8 0 4 4 0 008 0zM4 21a8 8 0 0116 0' },
  { href: '/positions/', label: 'Positions', icon: 'M4 19V5m0 14h16M8 15l3-4 3 2 4-6' },
  { href: '/history/', label: 'History', icon: 'M12 8v4l3 2M21 12a9 9 0 11-18 0 9 9 0 0118 0z' },
  { href: '/settings/', label: 'Settings', icon: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z' },
];

function Icon({ d }: { d: string }) {
  return <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;
}

/** Applies the display preference saved in Settings → Display (any device); shows "ET" while on. */
function DisplayZone() {
  const { data } = useApi<any>('/settings', { events: ['settings'] });
  useEffect(() => { if (data?.display) setDisplayPrefs(data.display); }, [data]);
  const p = useDisplayPrefs();
  return p.timeZone === 'America/New_York' ? <span title="Times are shown in US Eastern time (New York)"><Badge>ET</Badge></span> : null;
}

function StateBadge() {
  const { data } = useApi<any>('/system/health', { refreshMs: 15000 });
  const ws = useWsState();
  const st = data?.tradingState?.state;
  return (
    <div className="flex items-center gap-1.5">
      {data && !data.worker?.alive && <Badge color="red">worker down</Badge>}
      {st === 'running' && <Badge color="green">running</Badge>}
      {st === 'paused_entries' && <Badge color="amber">entries paused</Badge>}
      {st === 'emergency_stop' && <Badge color="red">EMERGENCY STOP</Badge>}
      <span title={`realtime ${ws}`} className={cx('h-2 w-2 rounded-full', ws === 'open' ? 'bg-up' : 'bg-muted')} />
    </div>
  );
}

export function Shell({ children, title, actions }: { children: ReactNode; title: string; actions?: ReactNode }) {
  const path = usePathname();
  const active = (h: string) => (h === '/' ? path === '/' : path.startsWith(h.replace(/\/$/, '')));
  return (
    <div className="min-h-dvh md:flex">
      <aside className="sticky top-0 hidden h-dvh w-56 shrink-0 flex-col border-r border-line bg-panel p-3 md:flex">
        <div className="mb-6 px-2 pt-2 text-base font-bold tracking-tight">Copy<span className="text-accent">Trader</span></div>
        <nav className="flex flex-col gap-1">
          {NAV.map(n => (
            <Link key={n.href} href={n.href} className={cx('flex items-center gap-3 rounded-lg px-3 py-2 text-sm', active(n.href) ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-white/5 hover:text-text')}>
              <Icon d={n.icon} />{n.label}
            </Link>
          ))}
        </nav>
        <button className="mt-auto rounded-lg px-3 py-2 text-left text-sm text-muted hover:bg-white/5" onClick={async () => { await api('/auth/logout', { method: 'POST' }); window.location.href = '/login/'; }}>Sign out</button>
      </aside>
      <div className="min-w-0 flex-1 pb-24 md:pb-8">
        <header className="sticky top-0 z-30 flex items-center justify-between gap-2 border-b border-line bg-bg/90 px-4 py-3 backdrop-blur md:px-6">
          <h1 className="truncate text-lg font-semibold">{title}</h1>
          <div className="flex items-center gap-2">{actions}<DisplayZone /><StateBadge /></div>
        </header>
        <main className="mx-auto max-w-6xl space-y-4 p-4 md:p-6">{children}</main>
      </div>
      <nav className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-line bg-panel/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden">
        {NAV.map(n => (
          <Link key={n.href} href={n.href} className={cx('flex flex-col items-center gap-0.5 py-2 text-[11px]', active(n.href) ? 'text-accent' : 'text-muted')}>
            <Icon d={n.icon} />{n.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
