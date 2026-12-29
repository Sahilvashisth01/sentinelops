import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Radio, Search } from 'lucide-react';
import { auditApi } from '@/services';
import { useRealtime } from '@/contexts/RealtimeContext';
import { Card, CardContent } from '@/components/ui/card';
import { Input, Select } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, PageHeader, Pager } from '@/components/common/states';
import { humanize } from '@/utils/format';
import { When } from '@/components/common/When';

const RESOURCE_TYPES = ['MONITOR', 'INCIDENT', 'RECOVERY_POLICY', 'RECOVERY_EXECUTION', 'ALERT_CHANNEL', 'ALERT_DELIVERY', 'STATUS_PAGE', 'MAINTENANCE', 'ORGANIZATION', 'MEMBER', 'INVITATION', 'API_KEY', 'USER'];

function tone(action: string): 'down' | 'up' | 'degraded' | 'primary' | 'outline' {
  if (/DELETE|REMOVE|REVOKE|ESCALAT|FAIL|OPENED/.test(action)) return 'down';
  if (/RESOLV|SUCCEED|RECOVER|CREATE/.test(action)) return 'up';
  if (/ACK|PAUSE|ASSIGN/.test(action)) return 'degraded';
  if (/UPDATE|RESUME|CHANGE/.test(action)) return 'primary';
  return 'outline';
}

export function ActivityPage() {
  const { pollInterval } = useRealtime();
  const [q, setQ] = React.useState('');
  const [dq, setDq] = React.useState('');
  const [resourceType, setResourceType] = React.useState('');
  const [page, setPage] = React.useState(0);
  React.useEffect(() => { const t = setTimeout(() => { setDq(q); setPage(0); }, 300); return () => clearTimeout(t); }, [q]);
  const logs = useQuery({
    queryKey: ['audit', dq, resourceType, page],
    queryFn: () => auditApi.list({ q: dq || undefined, resourceType: resourceType || undefined, page, size: 50 }),
    refetchInterval: pollInterval || 30000,
  });

  return (
    <div>
      <PageHeader title="Activity logs" description="Immutable audit trail of user actions and automated system events in this organization" />
      <div className="mb-4 flex flex-wrap gap-2">
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
          <Input className="h-9 w-72 pl-8" placeholder="Search actor, action or details…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search activity" />
        </div>
        <Select className="h-9 w-56" value={resourceType} onChange={(e) => { setResourceType(e.target.value); setPage(0); }} aria-label="Resource type">
          <option value="">All resources</option>
          {RESOURCE_TYPES.map((r) => <option key={r} value={r}>{humanize(r)}</option>)}
        </Select>
      </div>
      <Card>
        <CardContent className="pt-4">
          {logs.isError ? <ErrorState error={logs.error} onRetry={() => logs.refetch()} /> : !logs.data ? <LoadingRows rows={8} /> :
            logs.data.content.length === 0 ? <EmptyState icon={Radio} title="No activity found" /> : (
              <>
                <Table>
                  <THead><TR><TH>Time</TH><TH>Actor</TH><TH>Action</TH><TH>Resource</TH><TH>Details</TH><TH>IP / correlation</TH></TR></THead>
                  <TBody>
                    {logs.data.content.map((l) => (
                      <TR key={l.id}>
                        <TD className="whitespace-nowrap text-xs"><When iso={l.createdAt} /></TD>
                        <TD className="text-xs">{l.actorLabel ?? 'system'}</TD>
                        <TD><Badge variant={tone(l.action)}>{l.action}</Badge></TD>
                        <TD className="text-xs">{humanize(l.resourceType)}</TD>
                        <TD className="max-w-md truncate text-xs text-muted-foreground" title={l.details ?? ''}>{l.details ?? '—'}</TD>
                        <TD className="font-mono text-[11px] text-muted-foreground">{l.ipAddress ?? '—'}<br />{l.correlationId?.slice(0, 12) ?? ''}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
                <Pager page={logs.data.page} totalPages={logs.data.totalPages} onChange={setPage} />
              </>
            )}
        </CardContent>
      </Card>
    </div>
  );
}
