import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Activity, AlertOctagon, ArrowUpRight, Clock, Gauge, LifeBuoy, ShieldAlert, XCircle } from 'lucide-react';
import { analyticsApi } from '@/services';
import { useRealtime } from '@/contexts/RealtimeContext';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, PageHeader, StatCard } from '@/components/common/states';
import { IncidentStatusBadge, ResultBadge, SeverityBadge } from '@/components/common/status';
import { COLORS, DonutChart, LatencyChart, UptimeChart } from '@/components/analytics/charts';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDuration, formatMs, formatPercent } from '@/utils/format';
import { When } from '@/components/common/When';

export function OverviewPage() {
  const { pollInterval } = useRealtime();
  const overview = useQuery({ queryKey: ['overview'], queryFn: analyticsApi.overview, refetchInterval: pollInterval || 30000 });
  const uptime = useQuery({ queryKey: ['overview', 'uptime'], queryFn: () => analyticsApi.uptime({ range: '24h' }), refetchInterval: 60000 });
  const latency = useQuery({ queryKey: ['overview', 'latency'], queryFn: () => analyticsApi.latency({ range: '24h' }), refetchInterval: 60000 });

  if (overview.isError) return <ErrorState error={overview.error} onRetry={() => overview.refetch()} />;
  const o = overview.data;

  return (
    <div>
      <PageHeader title="Overview" description="Real-time health of every API in this organization"
        actions={<Button asChild><Link to="/monitors/new">New monitor</Link></Button>} />
      {!o ? (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-[92px]" />)}</div>
      ) : o.totalMonitors === 0 ? (
        <EmptyState icon={Activity} title="No monitors yet" description="Register your first API endpoint to start collecting availability and latency data."
          action={<Button asChild><Link to="/monitors/new">Create monitor</Link></Button>} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="overview-stats">
            <StatCard label="Total monitors" value={o.totalMonitors} icon={Activity} sub={`${o.paused} paused · ${o.pending} pending`} />
            <StatCard label="Up" value={o.up} tone="up" icon={Activity} />
            <StatCard label="Degraded" value={o.degraded} tone={o.degraded ? 'degraded' : 'default'} icon={Gauge} />
            <StatCard label="Down" value={o.down} tone={o.down ? 'down' : 'default'} icon={XCircle} />
            <StatCard label="Open incidents" value={o.openIncidents} tone={o.openIncidents ? 'down' : 'default'} icon={ShieldAlert} />
            <StatCard label="Uptime (24h)" value={formatPercent(o.uptime24h, 3)} icon={ArrowUpRight} sub={`${o.totalChecks24h.toLocaleString()} checks`} />
            <StatCard label="Avg latency (24h)" value={formatMs(o.avgLatency24h)} icon={Clock} />
            <StatCard label="Failed checks (24h)" value={o.failedChecks24h.toLocaleString()} tone={o.failedChecks24h ? 'degraded' : 'default'} icon={AlertOctagon} />
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader><div><CardTitle>Response time</CardTitle><CardDescription>p50 / p95 / p99 across all monitors, last 24 hours</CardDescription></div></CardHeader>
              <CardContent>{latency.data ? <LatencyChart data={latency.data.series} bucket={latency.data.range.bucketSeconds} /> : <Skeleton className="h-[220px]" />}</CardContent>
            </Card>
            <Card>
              <CardHeader><div><CardTitle>Service status</CardTitle><CardDescription>Distribution by current state</CardDescription></div></CardHeader>
              <CardContent>
                <DonutChart data={[
                  { name: 'Up', value: o.up, color: COLORS.up },
                  { name: 'Degraded', value: o.degraded, color: COLORS.degraded },
                  { name: 'Down', value: o.down, color: COLORS.down },
                  { name: 'Paused', value: o.paused, color: COLORS.paused },
                  { name: 'Pending', value: o.pending, color: COLORS.pending },
                ]} />
              </CardContent>
            </Card>
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader><div><CardTitle>Uptime history</CardTitle><CardDescription>Successful + degraded checks over total, last 24 hours</CardDescription></div></CardHeader>
              <CardContent>{uptime.data ? <UptimeChart data={uptime.data.series} bucket={uptime.data.range.bucketSeconds} /> : <Skeleton className="h-[220px]" />}</CardContent>
            </Card>
            <Card>
              <CardHeader>
                <div><CardTitle>Recovery (30d)</CardTitle><CardDescription>Automated recovery outcomes</CardDescription></div>
                <LifeBuoy className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-3 text-sm">
                <Metric label="Success rate" value={formatPercent(o.recovery.successRate, 1)} />
                <Metric label="Executions" value={o.recovery.total} />
                <Metric label="Succeeded" value={o.recovery.succeeded} />
                <Metric label="Escalated / failed" value={o.recovery.escalated + o.recovery.failed} />
                <Metric label="Avg attempts" value={o.recovery.avgAttempts?.toFixed(1) ?? '—'} />
                <Metric label="Avg duration" value={formatDuration(o.recovery.avgDurationSeconds)} />
              </CardContent>
            </Card>
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-2">
            <Card>
              <CardHeader><CardTitle>Recent incidents</CardTitle><Link to="/incidents" className="text-xs text-primary hover:underline">View all</Link></CardHeader>
              <CardContent className="space-y-1">
                {!o.recentIncidents.length && <p className="py-6 text-center text-sm text-muted-foreground">No incidents — all quiet.</p>}
                {o.recentIncidents.map((i) => (
                  <Link key={i.id} to={`/incidents/${i.id}`} className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-accent/50">
                    <SeverityBadge severity={i.severity} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">#{i.number} {i.title}</div>
                      <div className="text-xs text-muted-foreground"><When iso={i.firstDetectedAt} relative /> · {formatDuration(i.durationSeconds)}</div>
                    </div>
                    <IncidentStatusBadge status={i.status} />
                  </Link>
                ))}
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle>Recent monitoring activity</CardTitle></CardHeader>
              <CardContent className="space-y-1">
                {!o.recentChecks.length && <p className="py-6 text-center text-sm text-muted-foreground">No checks recorded yet.</p>}
                {o.recentChecks.map((c) => (
                  <div key={c.id} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-sm">
                    <ResultBadge result={c.result} />
                    <span className="min-w-0 flex-1 truncate">{o.monitorNames[c.monitorId] ?? 'Monitor'}</span>
                    <span className="text-xs text-muted-foreground tabular">{c.httpStatus ?? c.failureType ?? '—'}</span>
                    <span className="w-16 text-right text-xs tabular">{formatMs(c.responseTimeMs)}</span>
                    <span className="w-16 text-right text-xs text-muted-foreground"><When iso={c.startedAt} relative /></span>
                  </div>
                ))}
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-md border bg-background/40 px-3 py-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 font-semibold tabular">{value}</div>
    </div>
  );
}
