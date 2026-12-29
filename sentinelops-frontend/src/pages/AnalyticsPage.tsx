import * as React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { analyticsApi, monitorApi } from '@/services';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Select } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { ErrorState, PageHeader, StatCard } from '@/components/common/states';
import { StatusBadge } from '@/components/common/status';
import { RangePicker, rangeQuery, type RangeValue } from '@/components/common/RangePicker';
import { COLORS, ChartEmpty, CountBarChart, DonutChart, ErrorRateChart, LatencyChart, RecoveryChart, UptimeChart } from '@/components/analytics/charts';
import { formatDuration, formatMs, formatPercent, humanize } from '@/utils/format';

const SEVERITY_COLORS: Record<string, string> = { CRITICAL: COLORS.down, MAJOR: COLORS.degraded, WARNING: COLORS.pending, INFO: COLORS.paused };
const CAUSE_COLORS = [COLORS.down, COLORS.degraded, COLORS.pending, COLORS.p95, COLORS.primary, COLORS.paused, COLORS.up];

export function AnalyticsPage() {
  const [range, setRange] = React.useState<RangeValue>({ range: '24h' });
  const [monitorId, setMonitorId] = React.useState('');
  const rq = { ...rangeQuery(range), monitorId: monitorId || undefined };
  const monitors = useQuery({ queryKey: ['monitors', 'all-names'], queryFn: () => monitorApi.list({ size: 100, sort: 'name,asc' }) });
  const uptime = useQuery({ queryKey: ['analytics', 'uptime', rq], queryFn: () => analyticsApi.uptime(rq) });
  const latency = useQuery({ queryKey: ['analytics', 'latency', rq], queryFn: () => analyticsApi.latency(rq) });
  const incidents = useQuery({ queryKey: ['analytics', 'incidents', rq], queryFn: () => analyticsApi.incidents(rq) });
  const recovery = useQuery({ queryKey: ['analytics', 'recovery', rangeQuery(range)], queryFn: () => analyticsApi.recovery(rangeQuery(range)) });
  const perf = useQuery({ queryKey: ['analytics', 'monitors', rangeQuery(range)], queryFn: () => analyticsApi.monitors(rangeQuery(range)) });

  const err = uptime.error ?? latency.error ?? incidents.error;
  if (err) return <ErrorState error={err} onRetry={() => { uptime.refetch(); latency.refetch(); incidents.refetch(); }} />;

  const u = uptime.data; const l = latency.data; const i = incidents.data; const r = recovery.data;
  const loading = <Skeleton className="h-[220px]" />;

  return (
    <div>
      <PageHeader title="Analytics" description={u ? `Source: ${u.range.source === 'raw' ? 'raw checks' : 'hourly rollups'} · bucket ${formatDuration(u.range.bucketSeconds)}` : 'Availability, latency and reliability over time'}
        actions={
          <>
            <Select className="h-8 w-52 text-xs" value={monitorId} onChange={(e) => setMonitorId(e.target.value)} aria-label="Monitor filter">
              <option value="">All monitors</option>
              {(monitors.data?.content ?? []).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </Select>
            <RangePicker value={range} onChange={setRange} />
          </>
        } />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8">
        <StatCard label="Uptime" value={formatPercent(u?.summary.uptime, 3)} tone="up" />
        <StatCard label="Error rate" value={formatPercent(u?.summary.errorRate, 2)} tone={u?.summary.errorRate ? 'degraded' : 'default'} />
        <StatCard label="Downtime" value={formatDuration(u?.summary.downtimeSeconds)} tone={u?.summary.downtimeSeconds ? 'down' : 'default'} />
        <StatCard label="Total checks" value={u?.summary.totalChecks.toLocaleString() ?? '—'} sub={u ? `${u.summary.failed.toLocaleString()} failed` : undefined} />
        <StatCard label="p50" value={formatMs(l?.summary.p50)} />
        <StatCard label="p95 / p99" value={formatMs(l?.summary.p95)} sub={`p99 ${formatMs(l?.summary.p99)}`} />
        <StatCard label="MTTD" value={formatDuration(i?.mttdSeconds)} sub="first failure → incident" />
        <StatCard label="MTTR" value={formatDuration(i?.mttrSeconds)} sub="first failure → resolved" />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader><div><CardTitle>Uptime over time</CardTitle><CardDescription>(successful + degraded) / total checks per bucket</CardDescription></div></CardHeader>
          <CardContent>{u ? <UptimeChart data={u.series} bucket={u.range.bucketSeconds} /> : loading}</CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Latency trends</CardTitle><CardDescription>Average, p50, p95 and p99 response time</CardDescription></div></CardHeader>
          <CardContent>{l ? <LatencyChart data={l.series} bucket={l.range.bucketSeconds} /> : loading}</CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Error rate</CardTitle><CardDescription>Check outcomes per bucket</CardDescription></div></CardHeader>
          <CardContent>{u ? <ErrorRateChart data={u.series} bucket={u.range.bucketSeconds} /> : loading}</CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Incident frequency</CardTitle><CardDescription>{i ? `${i.total} incidents · ${i.active} active · ${i.resolved} resolved` : ' '}</CardDescription></div></CardHeader>
          <CardContent>{i ? <CountBarChart data={i.series} bucket={i.range.bucketSeconds} /> : loading}</CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Recovery success</CardTitle><CardDescription>{r ? `${formatPercent(r.stats.successRate, 1)} success · avg ${formatDuration(r.stats.avgDurationSeconds)}` : ' '}</CardDescription></div></CardHeader>
          <CardContent>{r ? <RecoveryChart data={r.series} bucket={r.range.bucketSeconds} /> : loading}</CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Incidents by severity and root cause</CardTitle></div></CardHeader>
          <CardContent className="grid grid-cols-2 gap-2">
            {i && i.total > 0 ? (
              <>
                <DonutChart data={Object.entries(i.bySeverity).map(([k, v]) => ({ name: k, value: v, color: SEVERITY_COLORS[k] ?? COLORS.paused }))} />
                <DonutChart data={Object.entries(i.byRootCause).map(([k, v], idx) => ({ name: humanize(k), value: v, color: CAUSE_COLORS[idx % CAUSE_COLORS.length] }))} />
              </>
            ) : <div className="col-span-2"><ChartEmpty height={180} text="No incidents in this range" /></div>}
          </CardContent>
        </Card>
      </div>

      <Card className="mt-4">
        <CardHeader><div><CardTitle>Per-monitor reliability</CardTitle><CardDescription>Sorted by uptime, worst first</CardDescription></div></CardHeader>
        <CardContent>
          {!perf.data ? <Skeleton className="h-32" /> : (
            <Table>
              <THead><TR><TH>Monitor</TH><TH>Status</TH><TH>Checks</TH><TH>Uptime</TH><TH>Avg latency</TH><TH>p95</TH><TH>Incidents</TH></TR></THead>
              <TBody>
                {[...perf.data].sort((a, b) => (a.uptime ?? 2) - (b.uptime ?? 2)).map((m) => (
                  <TR key={m.monitorId}>
                    <TD><Link to={`/monitors/${m.monitorId}`} className="font-medium hover:underline">{m.name}</Link></TD>
                    <TD><StatusBadge status={m.status} /></TD>
                    <TD className="tabular">{m.totalChecks.toLocaleString()}</TD>
                    <TD className="tabular">{formatPercent(m.uptime, 3)}</TD>
                    <TD className="tabular">{formatMs(m.avgLatency)}</TD>
                    <TD className="tabular">{formatMs(m.p95Latency)}</TD>
                    <TD className="tabular">{m.incidents}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <p className="mt-3 text-xs text-muted-foreground">
        Uptime counts successful and degraded checks as available. Downtime is the time covered by DOWN incidents that overlaps the selected range.
        Ranges longer than 48 hours use hourly rollups, so percentiles there are count-weighted approximations.
      </p>
    </div>
  );
}
