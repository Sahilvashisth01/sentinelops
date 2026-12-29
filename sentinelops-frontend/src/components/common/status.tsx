import { Badge } from '@/components/ui/badge';
import { cn } from '@/utils/cn';
import type { IncidentStatus, MonitorStatus, Severity } from '@/types';

const statusVariant: Record<MonitorStatus, 'up' | 'degraded' | 'down' | 'paused' | 'pending'> = {
  UP: 'up', DEGRADED: 'degraded', DOWN: 'down', PAUSED: 'paused', PENDING: 'pending',
};
const statusColor: Record<MonitorStatus, string> = {
  UP: 'bg-status-up', DEGRADED: 'bg-status-degraded', DOWN: 'bg-status-down', PAUSED: 'bg-status-paused', PENDING: 'bg-status-pending',
};

export function StatusDot({ status, className }: { status: MonitorStatus; className?: string }) {
  const live = status === 'DOWN' || status === 'DEGRADED';
  return (
    <span className={cn('relative inline-flex h-2.5 w-2.5 shrink-0', className)} aria-hidden>
      {live && <span className={cn('absolute inline-flex h-full w-full rounded-full animate-pulse-ring', statusColor[status])} />}
      <span className={cn('relative inline-flex h-2.5 w-2.5 rounded-full', statusColor[status])} />
    </span>
  );
}

export function StatusBadge({ status }: { status: MonitorStatus }) {
  return (
    <Badge variant={statusVariant[status]} data-testid="status-badge">
      <StatusDot status={status} className="h-1.5 w-1.5 [&>span]:h-1.5 [&>span]:w-1.5" />
      {status}
    </Badge>
  );
}

const severityVariant: Record<Severity, 'down' | 'degraded' | 'pending' | 'paused'> = {
  CRITICAL: 'down', MAJOR: 'degraded', WARNING: 'pending', INFO: 'paused',
};

export function SeverityBadge({ severity }: { severity: Severity }) {
  return <Badge variant={severityVariant[severity]}>{severity}</Badge>;
}

const incidentVariant: Record<IncidentStatus, 'down' | 'degraded' | 'pending' | 'up' | 'paused'> = {
  OPEN: 'down', ACKNOWLEDGED: 'degraded', INVESTIGATING: 'pending', RESOLVED: 'up', CLOSED: 'paused',
};

export function IncidentStatusBadge({ status }: { status: IncidentStatus }) {
  return <Badge variant={incidentVariant[status]}>{status}</Badge>;
}

export function ResultBadge({ result }: { result: 'SUCCESS' | 'DEGRADED' | 'FAILURE' }) {
  const v = result === 'SUCCESS' ? 'up' : result === 'DEGRADED' ? 'degraded' : 'down';
  return <Badge variant={v}>{result}</Badge>;
}

/** Compact bar strip of recent check results (newest on the right). */
export function CheckStrip({ results }: { results: ('SUCCESS' | 'DEGRADED' | 'FAILURE')[] }) {
  return (
    <div className="flex h-6 items-end gap-[2px]" aria-label="Recent checks">
      {results.map((r, i) => (
        <span
          key={i}
          className={cn('w-1.5 rounded-sm', r === 'SUCCESS' ? 'h-full bg-status-up/80' : r === 'DEGRADED' ? 'h-4/5 bg-status-degraded' : 'h-full bg-status-down')}
        />
      ))}
    </div>
  );
}
