import * as React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Pause, Play, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';
import { monitorApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { useRealtime } from '@/contexts/RealtimeContext';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { Card } from '@/components/ui/card';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, PageHeader, Pager } from '@/components/common/states';
import { StatusBadge } from '@/components/common/status';
import { MonitorActions } from '@/components/monitors/MonitorActions';
import { Badge } from '@/components/ui/badge';
import { formatInterval, formatMs, formatPercent } from '@/utils/format';
import type { MonitorStatus } from '@/types';
import { When } from '@/components/common/When';

export function MonitorsPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const { pollInterval } = useRealtime();
  const [q, setQ] = React.useState('');
  const [debounced, setDebounced] = React.useState('');
  const [status, setStatus] = React.useState<MonitorStatus | ''>('');
  const [sort, setSort] = React.useState('name,asc');
  const [page, setPage] = React.useState(0);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());

  React.useEffect(() => {
    const t = setTimeout(() => { setDebounced(q); setPage(0); }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const query = useQuery({
    queryKey: ['monitors', { debounced, status, sort, page }],
    queryFn: () => monitorApi.list({ q: debounced, status, sort, page, size: 25 }),
    placeholderData: keepPreviousData,
    refetchInterval: pollInterval || 30000,
  });

  const bulk = async (pause: boolean) => {
    try {
      const ids = [...selected];
      const r = pause ? await monitorApi.bulkPause(ids) : await monitorApi.bulkResume(ids);
      toast.success(`${r.updated} monitors ${pause ? 'paused' : 'resumed'}`);
      setSelected(new Set());
      qc.invalidateQueries({ queryKey: ['monitors'] });
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  const rows = query.data?.content ?? [];
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));

  return (
    <div>
      <PageHeader title="Monitors" description="Every API endpoint SentinelOps is watching"
        actions={can('MEMBER') && <Button asChild><Link to="/monitors/new"><Plus /> Create monitor</Link></Button>} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input className="pl-8" placeholder="Search name or URL" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search monitors" />
        </div>
        <Select className="w-40" value={status} onChange={(e) => { setStatus(e.target.value as MonitorStatus | ''); setPage(0); }} aria-label="Filter by status">
          <option value="">All statuses</option>
          {(['UP', 'DEGRADED', 'DOWN', 'PAUSED', 'PENDING'] as const).map((s) => <option key={s} value={s}>{s}</option>)}
        </Select>
        <Select className="w-44" value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
          <option value="name,asc">Name</option>
          <option value="status,asc">Status</option>
          <option value="lastResponseTimeMs,desc">Slowest first</option>
          <option value="lastCheckedAt,desc">Recently checked</option>
          <option value="createdAt,desc">Newest</option>
        </Select>
        {selected.size > 0 && can('MEMBER') && (
          <div className="ml-auto flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">{selected.size} selected</span>
            <Button size="sm" variant="outline" onClick={() => bulk(true)}><Pause /> Pause</Button>
            <Button size="sm" variant="outline" onClick={() => bulk(false)}><Play /> Resume</Button>
          </div>
        )}
      </div>
      {query.isError ? <ErrorState error={query.error} onRetry={() => query.refetch()} />
        : query.isLoading ? <LoadingRows />
        : rows.length === 0 ? (
          <EmptyState icon={Activity} title={debounced || status ? 'No monitors match your filters' : 'No monitors yet'}
            description={debounced || status ? 'Try a different search or status.' : 'Create a monitor to start checking an API endpoint.'}
            action={can('MEMBER') && !debounced && !status && <Button asChild><Link to="/monitors/new">Create monitor</Link></Button>} />
        ) : (
          <Card>
            <Table>
              <THead>
                <TR>
                  <TH className="w-8"><input type="checkbox" aria-label="Select all" checked={allSelected}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))} /></TH>
                  <TH>Monitor</TH><TH>Status</TH><TH className="text-right">Response</TH><TH className="text-right">Uptime 24h</TH>
                  <TH>Interval</TH><TH>Last checked</TH><TH className="w-10" />
                </TR>
              </THead>
              <TBody>
                {rows.map((m) => (
                  <TR key={m.id} className="cursor-pointer" onClick={() => navigate(`/monitors/${m.id}`)} data-testid="monitor-row">
                    <TD onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" aria-label={`Select ${m.name}`} checked={selected.has(m.id)} onChange={() => {
                        const next = new Set(selected);
                        if (next.has(m.id)) next.delete(m.id); else next.add(m.id);
                        setSelected(next);
                      }} />
                    </TD>
                    <TD>
                      <div className="font-medium">{m.name} {m.flapping && <Badge variant="degraded" className="ml-1">flapping</Badge>}</div>
                      <div className="max-w-md truncate font-mono text-[11px] text-muted-foreground">{m.httpMethod} {m.url}</div>
                    </TD>
                    <TD><StatusBadge status={m.status} /></TD>
                    <TD className="text-right tabular">{formatMs(m.lastResponseTimeMs)}</TD>
                    <TD className="text-right tabular">{formatPercent(m.uptime24h)}</TD>
                    <TD className="text-muted-foreground">{formatInterval(m.checkIntervalSeconds)}</TD>
                    <TD className="text-muted-foreground"><When iso={m.lastCheckedAt} relative /></TD>
                    <TD onClick={(e) => e.stopPropagation()}><MonitorActions monitor={m} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        )}
      {query.data && <Pager page={query.data.page} totalPages={query.data.totalPages} onChange={setPage} />}
    </div>
  );
}
