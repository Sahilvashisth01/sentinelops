import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { toast } from 'sonner';
import { recoveryApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { RecoveryExecution } from '@/types';
import { formatDuration, formatMs, humanize } from '@/utils/format';
import { When } from '@/components/common/When';

export function executionVariant(status: string): 'up' | 'down' | 'degraded' | 'pending' | 'paused' {
  switch (status) {
    case 'SUCCEEDED': return 'up';
    case 'FAILED': case 'ESCALATED': return 'down';
    case 'PENDING_APPROVAL': return 'degraded';
    case 'SCHEDULED': case 'RUNNING': return 'pending';
    default: return 'paused';
  }
}

export function ApprovalButtons({ execution }: { execution: RecoveryExecution }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  if (execution.status !== 'PENDING_APPROVAL' || !can('ADMIN')) return null;
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    try {
      await fn();
      toast.success(msg);
      qc.invalidateQueries({ queryKey: ['recovery'] });
    } catch (e) { toast.error(errorMessage(e)); }
  };
  return (
    <div className="flex gap-2">
      <Button size="sm" onClick={() => act(() => recoveryApi.approve(execution.id), 'Recovery approved')}><Check /> Approve</Button>
      <Button size="sm" variant="outline" onClick={() => act(() => recoveryApi.reject(execution.id), 'Recovery rejected')}><X /> Reject</Button>
    </div>
  );
}

export function RecoveryExecutionCard({ execution: x }: { execution: RecoveryExecution }) {
  return (
    <div className="rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm">
          <Badge variant={executionVariant(x.status)}>{humanize(x.status)}</Badge>
          <span className="font-medium">{x.policyName ?? 'Deleted policy'}</span>
          <span className="text-xs text-muted-foreground">attempt {x.attempt}/{x.maxAttempts} · phase {x.phase.toLowerCase()}</span>
        </div>
        <ApprovalButtons execution={x} />
      </div>
      {x.outcomeMessage && <p className="mt-1 text-xs text-muted-foreground">{x.outcomeMessage}</p>}
      <div className="mt-1 text-xs text-muted-foreground">
        Started <When iso={x.startedAt ?? x.createdAt} />{x.finishedAt ? <> · finished <When iso={x.finishedAt} /> · {formatDuration(x.durationSeconds)}</> : x.nextRunAt ? <> · next step <When iso={x.nextRunAt} /></> : null}
        {' · '}<Link className="hover:underline" to={`/incidents/${x.incidentId}`}>incident #{x.incidentNumber}</Link>
      </div>
      {x.steps.length > 0 && (
        <ol className="mt-2 space-y-1 border-l pl-3">
          {x.steps.map((s) => (
            <li key={s.id} className="text-xs">
              <span className={s.status === 'SUCCEEDED' ? 'text-status-up' : s.status === 'FAILED' ? 'text-status-down' : 'text-muted-foreground'}>●</span>{' '}
              <span className="font-medium">#{s.attempt} {humanize(s.action)}</span>{' '}
              <span className="text-muted-foreground">{humanize(s.status)}{s.durationMs != null ? ` in ${formatMs(s.durationMs)}` : ''} — {s.detail}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
