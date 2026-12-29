import * as React from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, Download, MessageSquare, Search, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { incidentApi, orgApi, recoveryApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { useRealtime } from '@/contexts/RealtimeContext';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input, Select, Textarea } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, PageHeader, Pager } from '@/components/common/states';
import { IncidentStatusBadge, SeverityBadge } from '@/components/common/status';
import { RecoveryExecutionCard } from '@/components/recovery/RecoveryExecutionCard';
import { formatDateTime, formatDuration, humanize } from '@/utils/format';
import type { IncidentStatus, Severity, TimelineEntry } from '@/types';
import { When } from '@/components/common/When';

function useDebounced<T>(value: T, ms = 300) {
  const [v, setV] = React.useState(value);
  React.useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

export function IncidentsPage() {
  const navigate = useNavigate();
  const { pollInterval } = useRealtime();
  const [params, setParams] = useSearchParams();
  const state = params.get('state') ?? 'active';
  const severity = params.get('severity') ?? '';
  const [q, setQ] = React.useState(params.get('q') ?? '');
  const [from, setFrom] = React.useState('');
  const [to, setTo] = React.useState('');
  const [page, setPage] = React.useState(0);
  const dq = useDebounced(q);
  const query = {
    state, severity: severity || undefined, q: dq || undefined,
    from: from ? new Date(from).toISOString() : undefined, to: to ? new Date(to).toISOString() : undefined,
  };
  const list = useQuery({
    queryKey: ['incidents', query, page],
    queryFn: () => incidentApi.list({ ...query, page, size: 25 }),
    refetchInterval: pollInterval || 20000,
  });
  const set = (k: string, v: string) => { const p = new URLSearchParams(params); if (v) p.set(k, v); else p.delete(k); setParams(p); setPage(0); };

  const exportCsv = async () => {
    try {
      const csv = await incidentApi.exportCsv(query);
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const a = document.createElement('a');
      a.href = url; a.download = `incidents-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
      URL.revokeObjectURL(url);
    } catch (e) { toast.error(errorMessage(e)); }
  };

  return (
    <div>
      <PageHeader title="Incidents" description="Automatically opened when a monitor crosses its failure threshold; resolved after confirmed recovery"
        actions={<Button variant="outline" onClick={exportCsv}><Download /> Export CSV</Button>} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-md border bg-card p-0.5" role="group" aria-label="Incident state">
          {[['active', 'Active'], ['resolved', 'Resolved'], ['all', 'All']].map(([k, label]) => (
            <button key={k} type="button" aria-pressed={state === k} onClick={() => set('state', k)}
              className={`rounded px-3 py-1 text-xs font-medium ${state === k ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>
          ))}
        </div>
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
          <Input className="h-9 w-64 pl-8" placeholder="Search title, monitor…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} aria-label="Search incidents" />
        </div>
        <Select className="h-9 w-40" value={severity} onChange={(e) => set('severity', e.target.value)} aria-label="Severity filter">
          <option value="">All severities</option>
          {(['CRITICAL', 'MAJOR', 'WARNING', 'INFO'] as Severity[]).map((s) => <option key={s} value={s}>{s}</option>)}
        </Select>
        <Input type="datetime-local" className="h-9 w-48 text-xs" value={from} onChange={(e) => { setFrom(e.target.value); setPage(0); }} aria-label="From date" />
        <Input type="datetime-local" className="h-9 w-48 text-xs" value={to} onChange={(e) => { setTo(e.target.value); setPage(0); }} aria-label="To date" />
      </div>
      <Card>
        <CardContent className="pt-4">
          {list.isError ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : !list.data ? <LoadingRows /> :
            list.data.content.length === 0 ? (
              <EmptyState icon={ShieldCheck} title={state === 'active' ? 'No active incidents' : 'No incidents match'}
                description={state === 'active' ? 'All monitored APIs are within their thresholds.' : 'Try widening the filters.'} />
            ) : (
              <>
                <Table>
                  <THead><TR><TH>#</TH><TH>Incident</TH><TH>Severity</TH><TH>Status</TH><TH>Cause</TH><TH>Started</TH><TH>Duration</TH><TH>Assignee</TH></TR></THead>
                  <TBody>
                    {list.data.content.map((i) => (
                      <TR key={i.id} className="cursor-pointer" onClick={() => navigate(`/incidents/${i.id}`)}>
                        <TD className="tabular text-muted-foreground">#{i.number}</TD>
                        <TD>
                          <Link to={`/incidents/${i.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>{i.title}</Link>
                          <div className="text-xs text-muted-foreground">{i.monitorName} · {i.failedChecks} failed checks</div>
                        </TD>
                        <TD><SeverityBadge severity={i.severity} /></TD>
                        <TD><IncidentStatusBadge status={i.status} /></TD>
                        <TD className="text-xs">{humanize(i.failureType)}</TD>
                        <TD className="whitespace-nowrap text-xs"><When iso={i.firstDetectedAt} relative /></TD>
                        <TD className="tabular">{formatDuration(i.durationSeconds)}</TD>
                        <TD className="text-xs">{i.assigneeName ?? <span className="text-muted-foreground">Unassigned</span>}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
                <Pager page={list.data.page} totalPages={list.data.totalPages} onChange={setPage} />
              </>
            )}
        </CardContent>
      </Card>
    </div>
  );
}

const STATUS_FLOW: IncidentStatus[] = ['INVESTIGATING', 'RESOLVED', 'CLOSED'];

export function IncidentDetailPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const { can, currentOrg } = useAuth();
  const { pollInterval } = useRealtime();
  const [comment, setComment] = React.useState('');
  const detail = useQuery({ queryKey: ['incident', id], queryFn: () => incidentApi.get(id), refetchInterval: pollInterval || 15000 });
  const executions = useQuery({ queryKey: ['recovery', 'incident', id], queryFn: () => recoveryApi.forIncident(id), refetchInterval: pollInterval || 15000 });
  const members = useQuery({ queryKey: ['members', currentOrg?.id], queryFn: () => orgApi.members(currentOrg!.id), enabled: !!currentOrg });

  const mutate = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['incident', id] }); qc.invalidateQueries({ queryKey: ['incidents'] }); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (detail.isError) return <ErrorState error={detail.error} onRetry={() => detail.refetch()} />;
  const d = detail.data;
  if (!d) return <div className="space-y-4"><Skeleton className="h-16" /><Skeleton className="h-64" /></div>;
  const i = d.incident;
  const active = i.status !== 'RESOLVED' && i.status !== 'CLOSED';
  const member = can('MEMBER');

  return (
    <div>
      <Link to="/incidents" className="mb-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3 w-3" /> Incidents</Link>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <span className="tabular text-muted-foreground">#{i.number}</span>
            <h1 className="text-xl font-semibold tracking-tight">{i.title}</h1>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <SeverityBadge severity={i.severity} /><IncidentStatusBadge status={i.status} />
            <span className="text-xs text-muted-foreground">on <Link className="hover:underline" to={`/monitors/${i.monitorId}`}>{i.monitorName}</Link></span>
          </div>
        </div>
        {member && (
          <div className="flex flex-wrap items-center gap-2">
            {i.status === 'OPEN' && (
              <Button onClick={() => mutate.mutate(() => incidentApi.acknowledge(id).then(() => toast.success('Incident acknowledged')))} loading={mutate.isPending}>
                <CheckCircle2 /> Acknowledge
              </Button>
            )}
            <Select className="h-9 w-44" aria-label="Change status" value=""
              onChange={(e) => { const s = e.target.value as IncidentStatus; if (s) mutate.mutate(() => incidentApi.setStatus(id, s).then(() => toast.success(`Marked ${s.toLowerCase()}`))); }}>
              <option value="">Change status…</option>
              {STATUS_FLOW.filter((s) => s !== i.status && (active ? s !== 'CLOSED' : i.status === 'RESOLVED' && s === 'CLOSED')).map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
            </Select>
          </div>
        )}
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          {d.description && <Card><CardContent className="pt-4 text-sm text-muted-foreground">{d.description}</CardContent></Card>}
          <Card>
            <CardHeader><CardTitle>Timeline</CardTitle></CardHeader>
            <CardContent>
              <Timeline entries={d.timeline} />
              {member && (
                <form className="mt-4 flex flex-col gap-2" onSubmit={(e) => {
                  e.preventDefault();
                  if (!comment.trim()) return;
                  mutate.mutate(() => incidentApi.comment(id, comment.trim()).then(() => setComment('')));
                }}>
                  <Textarea rows={3} placeholder="Add an update or investigation note…" value={comment} onChange={(e) => setComment(e.target.value)} aria-label="Comment" maxLength={4000} />
                  <div className="flex justify-end"><Button type="submit" size="sm" disabled={!comment.trim()} loading={mutate.isPending}><MessageSquare /> Comment</Button></div>
                </form>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Automated recovery</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {!executions.data ? <LoadingRows rows={2} /> : executions.data.length === 0
                ? <p className="text-sm text-muted-foreground">No recovery executions. Attach a recovery policy to the monitor to enable automated recovery.</p>
                : executions.data.map((x) => <RecoveryExecutionCard key={x.id} execution={x} />)}
            </CardContent>
          </Card>
        </div>
        <Card className="h-fit">
          <CardHeader><CardTitle>Details</CardTitle></CardHeader>
          <CardContent className="space-y-0 text-sm">
            {[
              ['Failure type', humanize(i.failureType)],
              ['Root cause category', humanize(i.rootCauseCategory)],
              ['Kind', i.kind],
              ['First failure', formatDateTime(i.firstFailureAt)],
              ['Detected', formatDateTime(i.firstDetectedAt)],
              ['Last failing check', formatDateTime(i.lastDetectedAt)],
              ['Resolved', formatDateTime(i.resolvedAt)],
              ['Duration', formatDuration(i.durationSeconds)],
              ['Failed checks', i.failedChecks],
              ['Acknowledged', d.acknowledgedAt ? <>{d.acknowledgedByName ?? ''} · <When iso={d.acknowledgedAt} /></> : '—'],
              ['Recovery action', d.recoveryAction ? d.recoveryAction.split(',').map(humanize).join(', ') : '—'],
              ['Recovery outcome', humanize(i.recoveryOutcome)],
              ['Resolution', d.resolutionNote ?? '—'],
            ].map(([k, v]) => (
              <div key={String(k)} className="flex justify-between gap-3 border-b py-2 last:border-0">
                <span className="shrink-0 text-muted-foreground">{k}</span><span className="min-w-0 break-words text-right">{v}</span>
              </div>
            ))}
            <div className="pt-3">
              <label className="mb-1 block text-xs text-muted-foreground" htmlFor="assignee">Assignee</label>
              <Select id="assignee" disabled={!member} value={i.assigneeId ?? ''}
                onChange={(e) => mutate.mutate(() => incidentApi.assign(id, e.target.value || null).then(() => toast.success('Assignment updated')))}>
                <option value="">Unassigned</option>
                {(members.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName} ({m.role.toLowerCase()})</option>)}
              </Select>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

const DOT: Record<string, string> = {
  OPENED: 'bg-status-down', ESCALATED: 'bg-status-down', RESOLVED: 'bg-status-up', RECOVERY_SUCCEEDED: 'bg-status-up',
  ACKNOWLEDGED: 'bg-status-degraded', COMMENT: 'bg-primary',
};

function Timeline({ entries }: { entries: TimelineEntry[] }) {
  if (!entries.length) return <p className="text-sm text-muted-foreground">No events yet.</p>;
  return (
    <ol className="relative space-y-4 border-l pl-5" aria-label="Incident timeline">
      {entries.map((e) => (
        <li key={e.id} className="relative">
          <span className={`absolute -left-[25px] top-1.5 h-2.5 w-2.5 rounded-full ring-4 ring-card ${DOT[e.type] ?? 'bg-muted-foreground'}`} />
          <div className="flex flex-wrap items-baseline gap-2 text-xs">
            <span className="font-medium text-foreground">{humanize(e.type)}</span>
            <span className="text-muted-foreground">{e.actorName ?? 'SentinelOps'} · <When iso={e.createdAt} /></span>
          </div>
          <p className="mt-0.5 whitespace-pre-wrap text-sm text-muted-foreground">{e.message}</p>
        </li>
      ))}
    </ol>
  );
}
