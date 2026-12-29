import * as React from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ExternalLink, Pencil } from 'lucide-react';
import { analyticsApi, incidentApi, monitorApi, notificationApi, recoveryApi } from '@/services';
import { useRealtime } from '@/contexts/RealtimeContext';
import { useAuth } from '@/contexts/AuthContext';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyState, ErrorState, LoadingRows, Pager, StatCard } from '@/components/common/states';
import { CheckStrip, IncidentStatusBadge, ResultBadge, SeverityBadge, StatusBadge } from '@/components/common/status';
import { RangePicker, rangeQuery, type RangeValue } from '@/components/common/RangePicker';
import { ErrorRateChart, LatencyChart, UptimeChart } from '@/components/analytics/charts';
import { MonitorActions } from '@/components/monitors/MonitorActions';
import { formatDuration, formatInterval, formatMs, formatPercent, humanize, timeAgo } from '@/utils/format';
import type { Monitor } from '@/types';
import { When } from '@/components/common/When';

export function MonitorDetailPage() {
  const { id = '' } = useParams();
  const { pollInterval } = useRealtime();
  const [range, setRange] = React.useState<RangeValue>({ range: '24h' });
  const [checkPage, setCheckPage] = React.useState(0);
  const rq = { ...rangeQuery(range), monitorId: id };

  const monitor = useQuery({ queryKey: ['monitor', id], queryFn: () => monitorApi.get(id), refetchInterval: pollInterval || 15000 });
  const uptime = useQuery({ queryKey: ['analytics', 'uptime', rq], queryFn: () => analyticsApi.uptime(rq) });
  const latency = useQuery({ queryKey: ['analytics', 'latency', rq], queryFn: () => analyticsApi.latency(rq) });
  const checks = useQuery({
    queryKey: ['checks', id, checkPage],
    queryFn: () => monitorApi.checks(id, { page: checkPage, size: 20 }),
    refetchInterval: pollInterval || 15000,
  });
  const incidents = useQuery({ queryKey: ['incidents', 'monitor', id], queryFn: () => incidentApi.forMonitor(id) });

  if (monitor.isError) return <ErrorState error={monitor.error} onRetry={() => monitor.refetch()} />;
  const m = monitor.data;
  if (!m) return <div className="space-y-4"><Skeleton className="h-16" /><Skeleton className="h-64" /></div>;

  const strip = (checks.data?.content ?? []).slice(0, 40).map((c) => c.result).reverse();

  return (
    <div>
      <Link to="/monitors" className="mb-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-3 w-3" /> Monitors
      </Link>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <h1 className="truncate text-xl font-semibold tracking-tight">{m.name}</h1>
            <StatusBadge status={m.status} />
            {m.flapping && <Badge variant="degraded">FLAPPING</Badge>}
          </div>
          <p className="mt-1 flex items-center gap-2 font-mono text-xs text-muted-foreground">
            <span className="rounded bg-muted px-1.5 py-0.5">{m.httpMethod}</span>
            <span className="truncate">{m.url}</span>
          </p>
          {m.description && <p className="mt-2 max-w-2xl text-sm text-muted-foreground">{m.description}</p>}
        </div>
        <div className="flex items-center gap-2">
          <EditButton id={m.id} />
          <MonitorActions monitor={m} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Current response" value={formatMs(m.lastResponseTimeMs)} sub={m.lastStatusCode ? `HTTP ${m.lastStatusCode}` : humanize(m.lastFailureType)} />
        <StatCard label="Uptime (range)" value={formatPercent(uptime.data?.summary.uptime, 3)}
          sub={uptime.data ? `${uptime.data.summary.totalChecks.toLocaleString()} checks` : undefined}
          tone={uptime.data?.summary.uptime != null && uptime.data.summary.uptime < 0.99 ? 'degraded' : 'up'} />
        <StatCard label="p95 latency (range)" value={formatMs(latency.data?.summary.p95)} sub={`p99 ${formatMs(latency.data?.summary.p99)}`} />
        <StatCard label="Last checked" value=<When iso={m.lastCheckedAt} relative /> sub={`every ${formatInterval(m.checkIntervalSeconds)} · next ${m.active ? timeAgo(m.nextCheckAt).replace(' ago', '') : 'paused'}`} />
      </div>

      <Card className="mt-4">
        <CardHeader>
          <div><CardTitle>Recent checks</CardTitle><CardDescription>Newest on the right</CardDescription></div>
          <span className="text-xs text-muted-foreground">
            {m.consecutiveFailures > 0 ? `${m.consecutiveFailures} consecutive failure(s)` : `${m.consecutiveSuccesses} consecutive success(es)`}
          </span>
        </CardHeader>
        <CardContent>{strip.length ? <CheckStrip results={strip} /> : <p className="text-sm text-muted-foreground">No checks yet.</p>}</CardContent>
      </Card>

      <div className="mt-6 mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Performance</h2>
        <RangePicker value={range} onChange={setRange} />
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader><div><CardTitle>Response time</CardTitle><CardDescription>avg, p50, p95, p99</CardDescription></div></CardHeader>
          <CardContent>{latency.data ? <LatencyChart data={latency.data.series} bucket={latency.data.range.bucketSeconds} /> : <Skeleton className="h-[220px]" />}</CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Uptime</CardTitle><CardDescription>Downtime {formatDuration(uptime.data?.summary.downtimeSeconds)}</CardDescription></div></CardHeader>
          <CardContent>{uptime.data ? <UptimeChart data={uptime.data.series} bucket={uptime.data.range.bucketSeconds} /> : <Skeleton className="h-[220px]" />}</CardContent>
        </Card>
        <Card className="xl:col-span-2">
          <CardHeader><div><CardTitle>Check outcomes</CardTitle><CardDescription>Error rate {formatPercent(uptime.data?.summary.errorRate, 2)}</CardDescription></div></CardHeader>
          <CardContent>{uptime.data ? <ErrorRateChart data={uptime.data.series} bucket={uptime.data.range.bucketSeconds} height={180} /> : <Skeleton className="h-[180px]" />}</CardContent>
        </Card>
      </div>

      <Tabs defaultValue="checks" className="mt-6">
        <TabsList>
          <TabsTrigger value="checks">Check log</TabsTrigger>
          <TabsTrigger value="incidents">Incidents</TabsTrigger>
          <TabsTrigger value="config">Configuration</TabsTrigger>
        </TabsList>
        <TabsContent value="checks">
          <Card>
            <CardContent className="pt-4">
              {checks.isError ? <ErrorState error={checks.error} onRetry={() => checks.refetch()} /> : !checks.data ? <LoadingRows /> :
                checks.data.content.length === 0 ? <EmptyState title="No checks recorded yet" description="The first scheduled check will run shortly." /> : (
                  <>
                    <Table>
                      <THead><TR><TH>Time</TH><TH>Result</TH><TH>Status</TH><TH>Response</TH><TH>Size</TH><TH>Kind</TH><TH>Worker / region</TH><TH>Detail</TH></TR></THead>
                      <TBody>
                        {checks.data.content.map((c) => (
                          <TR key={c.id}>
                            <TD className="whitespace-nowrap text-xs"><When iso={c.startedAt} /></TD>
                            <TD><ResultBadge result={c.result} /></TD>
                            <TD className="tabular">{c.httpStatus ?? '—'}</TD>
                            <TD className="tabular">{formatMs(c.responseTimeMs)}</TD>
                            <TD className="tabular text-xs">{c.responseSize != null ? `${(c.responseSize / 1024).toFixed(1)} KB` : '—'}</TD>
                            <TD className="text-xs">{humanize(c.kind)}{c.retryCount ? ` · ${c.retryCount} retr${c.retryCount > 1 ? 'ies' : 'y'}` : ''}</TD>
                            <TD className="font-mono text-[11px] text-muted-foreground">{c.workerId}<br />{c.region}</TD>
                            <TD className="max-w-xs truncate text-xs text-muted-foreground" title={c.errorMessage ?? ''}>
                              {c.failureType ? <span className="text-status-down">{humanize(c.failureType)}: </span> : null}{c.errorMessage ?? ''}
                            </TD>
                          </TR>
                        ))}
                      </TBody>
                    </Table>
                    <Pager page={checks.data.page} totalPages={checks.data.totalPages} onChange={setCheckPage} />
                  </>
                )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="incidents">
          <Card>
            <CardContent className="pt-4">
              {!incidents.data ? <LoadingRows rows={3} /> : incidents.data.content.length === 0 ? (
                <EmptyState title="No incidents" description="This monitor has never crossed its failure threshold." />
              ) : (
                <Table>
                  <THead><TR><TH>#</TH><TH>Title</TH><TH>Severity</TH><TH>Status</TH><TH>Started</TH><TH>Duration</TH><TH>Recovery</TH></TR></THead>
                  <TBody>
                    {incidents.data.content.map((i) => (
                      <TR key={i.id}>
                        <TD className="tabular text-muted-foreground">#{i.number}</TD>
                        <TD><Link className="font-medium hover:underline" to={`/incidents/${i.id}`}>{i.title}</Link></TD>
                        <TD><SeverityBadge severity={i.severity} /></TD>
                        <TD><IncidentStatusBadge status={i.status} /></TD>
                        <TD className="text-xs"><When iso={i.firstDetectedAt} /></TD>
                        <TD className="tabular">{formatDuration(i.durationSeconds)}</TD>
                        <TD className="text-xs">{humanize(i.recoveryOutcome)}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="config"><MonitorConfig m={m} /></TabsContent>
      </Tabs>
    </div>
  );
}

function EditButton({ id }: { id: string }) {
  const { can } = useAuth();
  if (!can('MEMBER')) return null;
  return <Button variant="outline" size="sm" asChild><Link to={`/monitors/${id}/edit`}><Pencil /> Edit</Link></Button>;
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b py-2 text-sm last:border-0">
      <span className="text-muted-foreground">{k}</span>
      <span className="text-right font-medium">{v}</span>
    </div>
  );
}

function MonitorConfig({ m }: { m: Monitor }) {
  const policies = useQuery({ queryKey: ['recovery', 'policies'], queryFn: recoveryApi.policies });
  const channels = useQuery({ queryKey: ['channels'], queryFn: notificationApi.channels });
  const policy = policies.data?.find((p) => p.id === m.recoveryPolicyId);
  const routed = (channels.data ?? []).filter((c) => c.enabled && (c.monitorIds.length === 0 || c.monitorIds.includes(m.id)));
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card>
        <CardHeader><CardTitle>Request & validation</CardTitle></CardHeader>
        <CardContent>
          <Row k="Method" v={m.httpMethod + (m.httpMethod === 'POST' ? ' (declared safe)' : '')} />
          <Row k="Expected status" v={<span className="font-mono">{m.expectedStatusCodes}</span>} />
          <Row k="Body contains" v={m.expectedBodyContains ?? '—'} />
          <Row k="JSON assertion" v={m.expectedJsonPath ? <span className="font-mono">{m.expectedJsonPath} = {m.expectedJsonValue ?? '(exists)'}</span> : '—'} />
          <Row k="Authentication" v={m.authType === 'NONE' ? 'None' : `${humanize(m.authType)} ${m.authHint ? `(${m.authHint})` : ''}`} />
          <Row k="Headers" v={m.headers.length ? m.headers.map((h) => <div key={h.name} className="font-mono text-xs">{h.name}: {h.maskedValue}</div>) : '—'} />
          <Row k="Redirects" v={m.followRedirects ? 'Follow (validated)' : 'Not followed'} />
          <Row k="Region" v={m.region} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Thresholds</CardTitle></CardHeader>
        <CardContent>
          <Row k="Check interval" v={formatInterval(m.checkIntervalSeconds)} />
          <Row k="Timeout" v={formatMs(m.timeoutMs)} />
          <Row k="Max response time" v={formatMs(m.maxResponseTimeMs)} />
          <Row k="Retries per check" v={m.httpMethod === 'POST' ? '0 (POST is never retried)' : `${m.retryCount} × ${formatMs(m.retryDelayMs)}`} />
          <Row k="DOWN after" v={`${m.failureThreshold} consecutive failures`} />
          <Row k="DEGRADED after" v={`${m.degradedThreshold} slow checks`} />
          <Row k="Recovered after" v={`${m.recoveryThreshold} consecutive successes`} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Recovery & alerting</CardTitle></CardHeader>
        <CardContent>
          <Row k="Recovery policy" v={policy ? <Link className="hover:underline" to="/recovery">{policy.name}</Link> : 'None'} />
          {policy && <Row k="Actions" v={policy.actions.map(humanize).join(', ')} />}
          {policy && <Row k="Approval" v={policy.requiresApproval ? 'Manual approval required' : 'Automatic'} />}
          <Row k="Alert channels" v={routed.length ? routed.map((c) => <div key={c.id}>{c.name} <span className="text-muted-foreground">({c.type.toLowerCase()}, ≥{c.minSeverity.toLowerCase()})</span></div>) : 'No channels route this monitor'} />
          <div className="pt-3">
            <Button variant="outline" size="sm" asChild><Link to="/alerts"><ExternalLink /> Manage channels</Link></Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
