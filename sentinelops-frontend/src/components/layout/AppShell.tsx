import * as React from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, BarChart3, Bell, BellRing, Building2, Check, ChevronsUpDown, Globe, LayoutDashboard, LifeBuoy, LogOut, Menu,
  Moon, Radio, Settings, ShieldAlert, Sun, Users, Wrench, X,
} from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { useRealtime } from '@/contexts/RealtimeContext';
import { useTheme } from '@/contexts/ThemeContext';
import { notificationApi } from '@/services';
import { Dropdown, DropdownContent, DropdownItem, DropdownLabel, DropdownSeparator, DropdownTrigger } from '@/components/ui/dropdown';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/utils/cn';
import * as Popover from '@radix-ui/react-popover';
import type { RealtimeStatus } from '@/realtime/eventStream';
import { When } from '@/components/common/When';

const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/monitors', label: 'Monitors', icon: Activity },
  { to: '/incidents', label: 'Incidents', icon: ShieldAlert },
  { to: '/recovery', label: 'Recovery Workflows', icon: LifeBuoy },
  { to: '/analytics', label: 'Analytics', icon: BarChart3 },
  { to: '/alerts', label: 'Alert Channels', icon: BellRing },
  { to: '/status-pages', label: 'Status Pages', icon: Globe },
  { to: '/maintenance', label: 'Maintenance', icon: Wrench },
  { to: '/activity', label: 'Activity Logs', icon: Radio },
  { to: '/team', label: 'Team', icon: Users },
  { to: '/settings', label: 'Settings', icon: Settings },
];

export function Logo({ className }: { className?: string }) {
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <svg viewBox="0 0 32 32" className="h-6 w-6" aria-hidden>
        <path d="M16 4l10 4.5v6.5c0 6.5-4.4 11-10 13-5.6-2-10-6.5-10-13V8.5z" fill="hsl(var(--primary) / 0.12)" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinejoin="round" />
        <path d="M11 16.5l3.2 3.2 6.6-6.6" fill="none" stroke="hsl(var(--status-up))" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="text-[15px] font-semibold tracking-tight">SentinelOps</span>
    </div>
  );
}

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const { organizations, currentOrg, switchOrg } = useAuth();
  const navigate = useNavigate();
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 items-center px-4"><Logo /></div>
      <div className="px-3 pb-2">
        <Dropdown>
          <DropdownTrigger asChild>
            <button className="flex w-full items-center gap-2 rounded-md border bg-card px-2.5 py-2 text-left text-sm hover:bg-accent" data-testid="org-switcher">
              <div className="flex h-6 w-6 items-center justify-center rounded bg-primary/15 text-xs font-semibold text-primary">
                {currentOrg?.name.slice(0, 1).toUpperCase() ?? '?'}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{currentOrg?.name ?? 'No organization'}</div>
                <div className="text-[11px] text-muted-foreground">{currentOrg?.role}</div>
              </div>
              <ChevronsUpDown className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          </DropdownTrigger>
          <DropdownContent className="w-56">
            <DropdownLabel>Organizations</DropdownLabel>
            {organizations.map((o) => (
              <DropdownItem key={o.id} onSelect={() => { switchOrg(o.id); navigate('/'); }}>
                <Building2 /> <span className="flex-1 truncate">{o.name}</span>
                {o.id === currentOrg?.id && <Check className="text-primary" />}
              </DropdownItem>
            ))}
            <DropdownSeparator />
            <DropdownItem onSelect={() => navigate('/onboarding')}>+ New organization</DropdownItem>
          </DropdownContent>
        </Dropdown>
      </div>
      <nav className="flex-1 space-y-0.5 overflow-y-auto px-3 py-2 scrollbar-thin">
        {NAV.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            onClick={onNavigate}
            className={({ isActive }) =>
              cn('flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm transition-colors',
                isActive ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground')
            }
          >
            <item.icon className="h-4 w-4" />
            {item.label}
          </NavLink>
        ))}
      </nav>
      <div className="border-t p-3 text-[11px] text-muted-foreground">API reliability & recovery</div>
    </div>
  );
}

function NotificationsBell() {
  const { pollInterval } = useRealtime();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data } = useQuery({ queryKey: ['inbox'], queryFn: notificationApi.inbox, refetchInterval: pollInterval || 60000 });
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button variant="ghost" size="icon" aria-label="Notifications" className="relative">
          <Bell />
          {!!data?.unread && (
            <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-status-down px-1 text-[10px] font-semibold text-white">
              {data.unread > 9 ? '9+' : data.unread}
            </span>
          )}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} className="z-50 w-80 rounded-lg border bg-popover shadow-xl animate-fade-in">
          <div className="flex items-center justify-between border-b px-3 py-2">
            <span className="text-sm font-semibold">Notifications</span>
            <button className="text-xs text-primary hover:underline"
              onClick={async () => { await notificationApi.readAll(); qc.invalidateQueries({ queryKey: ['inbox'] }); }}>
              Mark all read
            </button>
          </div>
          <div className="max-h-96 overflow-y-auto scrollbar-thin">
            {!data?.items.length && <p className="px-3 py-8 text-center text-sm text-muted-foreground">You're all caught up</p>}
            {data?.items.map((n) => (
              <button key={n.id} className={cn('block w-full border-b px-3 py-2.5 text-left last:border-0 hover:bg-accent/50', !n.readAt && 'bg-primary/5')}
                onClick={async () => {
                  await notificationApi.read(n.id);
                  qc.invalidateQueries({ queryKey: ['inbox'] });
                  if (n.link) navigate(n.link);
                }}>
                <div className="flex items-start gap-2">
                  {!n.readAt && <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />}
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{n.title}</div>
                    <div className="text-[11px] text-muted-foreground"><When iso={n.createdAt} relative /></div>
                  </div>
                </div>
              </button>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

const REALTIME_LABELS: Record<RealtimeStatus, { label: string; tooltip: string; dot: string }> = {
  live: { label: 'Live', tooltip: 'Live updates connected', dot: 'bg-status-up' },
  connecting: { label: 'Connecting', tooltip: 'Connecting to live updates…', dot: 'bg-status-pending animate-pulse' },
  reconnecting: { label: 'Reconnecting', tooltip: 'Connection lost — reconnecting; missed updates are replayed on reconnect', dot: 'bg-status-degraded animate-pulse' },
  polling: { label: 'Polling', tooltip: 'Live updates unavailable — polling every 15s', dot: 'bg-status-degraded' },
};

export function AppShell() {
  const { user, logout } = useAuth();
  const { status: realtime } = useRealtime();
  const { theme, setTheme } = useTheme();
  const [mobileOpen, setMobileOpen] = React.useState(false);
  const navigate = useNavigate();
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 border-r bg-sidebar lg:block"><Sidebar /></aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/60" onClick={() => setMobileOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-64 border-r bg-sidebar">
            <button className="absolute right-3 top-4" onClick={() => setMobileOpen(false)} aria-label="Close menu"><X className="h-4 w-4" /></button>
            <Sidebar onNavigate={() => setMobileOpen(false)} />
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b bg-background/80 px-4 backdrop-blur lg:px-8">
          <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open menu"><Menu /></Button>
          <div className="flex-1" />
          <Tooltip content={REALTIME_LABELS[realtime].tooltip}>
            <div className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] text-muted-foreground" data-testid="realtime-indicator" data-status={realtime}>
              <span className={cn('h-1.5 w-1.5 rounded-full', REALTIME_LABELS[realtime].dot)} />
              {REALTIME_LABELS[realtime].label}
            </div>
          </Tooltip>
          <Button variant="ghost" size="icon" aria-label="Toggle theme" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>
            {theme === 'light' ? <Moon /> : <Sun />}
          </Button>
          <NotificationsBell />
          <Dropdown>
            <DropdownTrigger asChild>
              <button className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary" aria-label="User menu">
                {user?.fullName.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase()}
              </button>
            </DropdownTrigger>
            <DropdownContent align="end" className="w-56">
              <DropdownLabel>
                <div className="font-medium text-foreground">{user?.fullName}</div>
                <div className="truncate">{user?.email}</div>
              </DropdownLabel>
              <DropdownSeparator />
              <DropdownItem asChild><Link to="/settings"><Settings /> Settings</Link></DropdownItem>
              <DropdownItem onSelect={async () => { await logout(); navigate('/login'); }}><LogOut /> Sign out</DropdownItem>
            </DropdownContent>
          </Dropdown>
        </header>
        <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 lg:px-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
