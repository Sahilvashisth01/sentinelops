import * as React from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { LifeBuoy, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { recoveryApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { useRealtime } from '@/contexts/RealtimeContext';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox, Field, Input, Select, Textarea } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, PageHeader, Pager, StatCard } from '@/components/common/states';
import { ApprovalButtons, executionVariant } from '@/components/recovery/RecoveryExecutionCard';
import { formatDuration, formatPercent, humanize } from '@/utils/format';
import type { RecoveryActionType, RecoveryPolicy } from '@/types';
import { When } from '@/components/common/When';

const ACTIONS: { value: RecoveryActionType; label: string; help: string }[] = [
  { value: 'RETRY_HEALTH_CHECK', label: 'Retry health check', help: 'Re-probe the endpoint with backoff to rule out transient failures.' },
  { value: 'WEBHOOK', label: 'Call recovery webhook', help: 'POST a signed JSON payload to your own approved restart/failover endpoint.' },
  { value: 'NOTIFY_TEAM', label: 'Notify the team', help: 'Send a recovery-in-progress notification through routed alert channels.' },
];

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
export const policySchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  description: z.string().max(500).optional(),
  enabled: z.boolean(),
  minSeverity: z.enum(['INFO', 'WARNING', 'MAJOR', 'CRITICAL']),
  actions: z.array(z.enum(['RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM'])).min(1, 'Select at least one action'),
  initialDelaySeconds: int(0, 3600),
  maxAttempts: int(1, 10),
  backoffBaseSeconds: int(1, 3600),
  backoffMultiplier: z.coerce.number().min(1).max(10),
  maxBackoffSeconds: int(1, 86400),
  cooldownSeconds: int(0, 86400),
  actionTimeoutSeconds: int(1, 60),
  verificationChecks: int(1, 10),
  verificationDelaySeconds: int(0, 600),
  requiresApproval: z.boolean(),
  webhookUrl: z.string().max(2048).optional(),
  webhookSecret: z.string().max(256).optional(),
  webhookIdempotent: z.boolean(),
  escalateOnFailure: z.boolean(),
}).superRefine((v, ctx) => {
  if (v.actions.includes('WEBHOOK')) {
    if (!v.webhookUrl || !/^https?:\/\//i.test(v.webhookUrl)) ctx.addIssue({ code: 'custom', path: ['webhookUrl'], message: 'An http(s) webhook URL is required for the webhook action' });
  }
});
type PolicyForm = z.infer<typeof policySchema>;

const DEFAULTS: PolicyForm = {
  name: '', description: '', enabled: true, minSeverity: 'WARNING', actions: ['RETRY_HEALTH_CHECK', 'NOTIFY_TEAM'],
  initialDelaySeconds: 5, maxAttempts: 3, backoffBaseSeconds: 10, backoffMultiplier: 2, maxBackoffSeconds: 300, cooldownSeconds: 600,
  actionTimeoutSeconds: 10, verificationChecks: 2, verificationDelaySeconds: 5, requiresApproval: false,
  webhookUrl: '', webhookSecret: '', webhookIdempotent: false, escalateOnFailure: true,
};

function fromPolicy(p: RecoveryPolicy): PolicyForm {
  return { ...p, description: p.description ?? '', webhookUrl: p.webhookUrl ?? '', webhookSecret: '', backoffMultiplier: Number(p.backoffMultiplier) };
}

export function RecoveryPage() {
  const { can } = useAuth();
  const { pollInterval } = useRealtime();
  const [editing, setEditing] = React.useState<RecoveryPolicy | 'new' | null>(null);
  const [page, setPage] = React.useState(0);
  const [status, setStatus] = React.useState('');
  const qc = useQueryClient();
  const policies = useQuery({ queryKey: ['recovery', 'policies'], queryFn: recoveryApi.policies });
  const stats = useQuery({ queryKey: ['recovery', 'stats'], queryFn: () => recoveryApi.stats(30), refetchInterval: pollInterval || 30000 });
  const executions = useQuery({
    queryKey: ['recovery', 'executions', page, status],
    queryFn: () => recoveryApi.executions({ page, size: 20, status: status || undefined }),
    refetchInterval: pollInterval || 15000,
  });

  const remove = async (p: RecoveryPolicy) => {
    try {
      await recoveryApi.deletePolicy(p.id);
      toast.success('Policy deleted');
      qc.invalidateQueries({ queryKey: ['recovery'] });
    } catch (e) { toast.error(errorMessage(e)); }
  };

  const s = stats.data;
  return (
    <div>
      <PageHeader title="Recovery workflows" description="Safe, allowlisted recovery actions with backoff, cooldown, verification and escalation. No arbitrary scripts are ever executed."
        actions={can('ADMIN') && <Button onClick={() => setEditing('new')}><Plus /> New policy</Button>} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatCard label="Success rate (30d)" value={formatPercent(s?.successRate, 1)} tone="up" />
        <StatCard label="Executions" value={s?.total ?? '—'} sub={`${s?.active ?? 0} in progress`} />
        <StatCard label="Failed / escalated" value={s ? s.failed + s.escalated : '—'} tone={s && s.failed + s.escalated > 0 ? 'down' : 'default'} />
        <StatCard label="Avg attempts" value={s?.avgAttempts?.toFixed(1) ?? '—'} />
        <StatCard label="Avg recovery time" value={formatDuration(s?.avgDurationSeconds)} />
      </div>

      <h2 className="mb-3 mt-6 text-sm font-semibold">Policies</h2>
      {policies.isError ? <ErrorState error={policies.error} onRetry={() => policies.refetch()} /> : !policies.data ? <LoadingRows rows={3} /> :
        policies.data.length === 0 ? (
          <EmptyState icon={LifeBuoy} title="No recovery policies" description="Create a policy and attach it to monitors to recover automatically from failures."
            action={can('ADMIN') && <Button onClick={() => setEditing('new')}><Plus /> New policy</Button>} />
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {policies.data.map((p) => (
              <Card key={p.id}>
                <CardHeader>
                  <div>
                    <CardTitle className="flex items-center gap-2">{p.name} {!p.enabled && <Badge variant="paused">Disabled</Badge>} {p.requiresApproval && <Badge variant="degraded">Approval</Badge>}</CardTitle>
                    <CardDescription>{p.description || `Triggers for ${p.minSeverity.toLowerCase()} and above`}</CardDescription>
                  </div>
                  {can('ADMIN') && (
                    <div className="flex gap-1">
                      <Button variant="ghost" size="icon" aria-label={`Edit ${p.name}`} onClick={() => setEditing(p)}><Pencil /></Button>
                      <ConfirmDialog title={`Delete "${p.name}"?`} description={`It will be detached from ${p.monitorCount} monitor(s). Recovery history is kept.`}
                        confirmLabel="Delete" onConfirm={() => remove(p)}
                        trigger={<Button variant="ghost" size="icon" aria-label={`Delete ${p.name}`}><Trash2 /></Button>} />
                    </div>
                  )}
                </CardHeader>
                <CardContent>
                  <ol className="flex flex-wrap items-center gap-1.5 text-xs">
                    {p.actions.map((a, idx) => (
                      <li key={a} className="flex items-center gap-1.5">
                        {idx > 0 && <span className="text-muted-foreground">→</span>}
                        <span className="rounded border bg-muted/40 px-2 py-0.5">{humanize(a)}</span>
                      </li>
                    ))}
                    <li className="text-muted-foreground">→ verify ×{p.verificationChecks}{p.escalateOnFailure ? ' → escalate on failure' : ''}</li>
                  </ol>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-xs text-muted-foreground">
                    <span>Max attempts <b className="text-foreground">{p.maxAttempts}</b></span>
                    <span>Backoff <b className="text-foreground">{p.backoffBaseSeconds}s × {Number(p.backoffMultiplier)}</b></span>
                    <span>Cooldown <b className="text-foreground">{formatDuration(p.cooldownSeconds)}</b></span>
                    <span>Timeout <b className="text-foreground">{p.actionTimeoutSeconds}s</b></span>
                    <span>Monitors <b className="text-foreground">{p.monitorCount}</b></span>
                    {p.webhookUrl && <span className="col-span-3 truncate font-mono">{p.webhookUrl} {p.webhookSecretConfigured ? '(signed)' : ''}</span>}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

      <div className="mb-3 mt-6 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Execution history</h2>
        <Select className="h-8 w-44 text-xs" value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }} aria-label="Execution status filter">
          <option value="">All statuses</option>
          {['PENDING_APPROVAL', 'SCHEDULED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'ESCALATED', 'CANCELLED', 'REJECTED'].map((x) => <option key={x} value={x}>{humanize(x)}</option>)}
        </Select>
      </div>
      <Card>
        <CardContent className="pt-4">
          {executions.isError ? <ErrorState error={executions.error} onRetry={() => executions.refetch()} /> : !executions.data ? <LoadingRows /> :
            executions.data.content.length === 0 ? <EmptyState icon={ShieldCheck} title="No recovery executions yet" /> : (
              <>
                <Table>
                  <THead><TR><TH>Started</TH><TH>Monitor / incident</TH><TH>Policy</TH><TH>Status</TH><TH>Attempts</TH><TH>Duration</TH><TH>Outcome</TH><TH /></TR></THead>
                  <TBody>
                    {executions.data.content.map((x) => (
                      <TR key={x.id}>
                        <TD className="whitespace-nowrap text-xs"><When iso={x.startedAt ?? x.createdAt} /></TD>
                        <TD>
                          <Link className="font-medium hover:underline" to={`/monitors/${x.monitorId}`}>{x.monitorName}</Link>
                          <div className="text-xs"><Link className="text-muted-foreground hover:underline" to={`/incidents/${x.incidentId}`}>incident #{x.incidentNumber}</Link></div>
                        </TD>
                        <TD className="text-xs">{x.policyName ?? '—'}</TD>
                        <TD><Badge variant={executionVariant(x.status)}>{humanize(x.status)}</Badge></TD>
                        <TD className="tabular">{x.attempt}/{x.maxAttempts}</TD>
                        <TD className="tabular">{formatDuration(x.durationSeconds)}</TD>
                        <TD className="max-w-xs truncate text-xs text-muted-foreground" title={x.outcomeMessage ?? ''}>
                          {x.outcomeMessage ?? '—'}
                          {x.steps.some((st) => st.status === 'FAILED') && <div className="text-status-down">{x.steps.filter((st) => st.status === 'FAILED').length} failed action(s)</div>}
                        </TD>
                        <TD><ApprovalButtons execution={x} /></TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
                <Pager page={executions.data.page} totalPages={executions.data.totalPages} onChange={setPage} />
              </>
            )}
        </CardContent>
      </Card>

      <PolicyDialog editing={editing} onClose={() => setEditing(null)} />
    </div>
  );
}

function PolicyDialog({ editing, onClose }: { editing: RecoveryPolicy | 'new' | null; onClose: () => void }) {
  const qc = useQueryClient();
  const existing = editing && editing !== 'new' ? editing : null;
  const form = useForm<z.input<typeof policySchema>, unknown, PolicyForm>({ resolver: zodResolver(policySchema), defaultValues: DEFAULTS });
  const { register, handleSubmit, watch, setValue, reset, formState: { errors, isSubmitting } } = form;
  React.useEffect(() => { if (editing) reset(existing ? fromPolicy(existing) : DEFAULTS); }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const actions = watch('actions');

  const submit = handleSubmit(async (v) => {
    const body = { ...v, webhookUrl: v.webhookUrl || null, webhookSecret: v.webhookSecret || null, description: v.description || null };
    try {
      if (existing) await recoveryApi.updatePolicy(existing.id, body);
      else await recoveryApi.createPolicy(body);
      toast.success(existing ? 'Policy updated' : 'Policy created');
      qc.invalidateQueries({ queryKey: ['recovery'] });
      onClose();
    } catch (e) { toast.error(errorMessage(e)); }
  });

  const toggle = (a: RecoveryActionType) =>
    setValue('actions', actions.includes(a) ? actions.filter((x) => x !== a) : ACTIONS.map((x) => x.value).filter((x) => x === a || actions.includes(x)), { shouldValidate: true });

  return (
    <Dialog open={!!editing} onOpenChange={(o) => !o && onClose()}>
      <DialogContent wide>
        <DialogHeader>
          <DialogTitle>{existing ? 'Edit recovery policy' : 'New recovery policy'}</DialogTitle>
          <DialogDescription>Actions run in the order shown. Only these allowlisted actions exist; there is no way to run commands or scripts.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="max-h-[65vh] space-y-4 overflow-y-auto pr-1" noValidate>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Name" error={errors.name?.message} htmlFor="p-name"><Input id="p-name" {...register('name')} /></Field>
            <Field label="Minimum severity" htmlFor="p-sev">
              <Select id="p-sev" {...register('minSeverity')}>{['INFO', 'WARNING', 'MAJOR', 'CRITICAL'].map((x) => <option key={x}>{x}</option>)}</Select>
            </Field>
          </div>
          <Field label="Description" htmlFor="p-desc"><Textarea id="p-desc" rows={2} {...register('description')} /></Field>
          <fieldset>
            <legend className="mb-2 text-xs font-medium">Actions</legend>
            <div className="space-y-2">
              {ACTIONS.map((a) => (
                <label key={a.value} className="flex cursor-pointer items-start gap-3 rounded-md border p-2.5 text-sm hover:bg-muted/30">
                  <input type="checkbox" className="mt-0.5 accent-[hsl(var(--primary))]" checked={actions.includes(a.value)} onChange={() => toggle(a.value)} aria-label={a.label} />
                  <span><span className="font-medium">{a.label}</span><span className="block text-xs text-muted-foreground">{a.help}</span></span>
                </label>
              ))}
            </div>
            {errors.actions && <p className="mt-1 text-xs text-destructive">{errors.actions.message}</p>}
          </fieldset>
          {actions.includes('WEBHOOK') && (
            <div className="grid gap-3 rounded-md border p-3 md:grid-cols-2">
              <Field label="Webhook URL" error={errors.webhookUrl?.message} htmlFor="p-wh" hint="Validated against SSRF rules when called"><Input id="p-wh" placeholder="https://ops.example.com/restart" {...register('webhookUrl')} /></Field>
              <Field label="Signing secret" htmlFor="p-whs" hint={existing?.webhookSecretConfigured ? 'Configured. Leave blank to keep it.' : 'HMAC-SHA256 signature header'}>
                <Input id="p-whs" type="password" autoComplete="new-password" {...register('webhookSecret')} />
              </Field>
              <Checkbox label="Webhook is idempotent (safe to call on each attempt). Otherwise it is called at most once per incident." {...register('webhookIdempotent')} />
            </div>
          )}
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Initial delay (s)" error={errors.initialDelaySeconds?.message}><Input type="number" {...register('initialDelaySeconds')} /></Field>
            <Field label="Max attempts" error={errors.maxAttempts?.message}><Input type="number" {...register('maxAttempts')} /></Field>
            <Field label="Backoff base (s)" error={errors.backoffBaseSeconds?.message}><Input type="number" {...register('backoffBaseSeconds')} /></Field>
            <Field label="Backoff multiplier" error={errors.backoffMultiplier?.message}><Input type="number" step="0.1" {...register('backoffMultiplier')} /></Field>
            <Field label="Max backoff (s)" error={errors.maxBackoffSeconds?.message}><Input type="number" {...register('maxBackoffSeconds')} /></Field>
            <Field label="Cooldown (s)" error={errors.cooldownSeconds?.message} hint="Min gap between executions per monitor"><Input type="number" {...register('cooldownSeconds')} /></Field>
            <Field label="Action timeout (s)" error={errors.actionTimeoutSeconds?.message}><Input type="number" {...register('actionTimeoutSeconds')} /></Field>
            <Field label="Verification checks" error={errors.verificationChecks?.message}><Input type="number" {...register('verificationChecks')} /></Field>
            <Field label="Verification delay (s)" error={errors.verificationDelaySeconds?.message}><Input type="number" {...register('verificationDelaySeconds')} /></Field>
          </div>
          <div className="flex flex-wrap gap-5">
            <Checkbox label="Enabled" {...register('enabled')} />
            <Checkbox label="Require admin approval before running" {...register('requiresApproval')} />
            <Checkbox label="Escalate to admins if recovery fails" {...register('escalateOnFailure')} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={isSubmitting}>{existing ? 'Save changes' : 'Create policy'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
