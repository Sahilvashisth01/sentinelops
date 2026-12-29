import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { BellRing, Mail, Pencil, Plus, RotateCw, Send, Hash, Trash2, Webhook } from 'lucide-react';
import { toast } from 'sonner';
import { monitorApi, notificationApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { useRealtime } from '@/contexts/RealtimeContext';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox, Field, Input, Select } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, PageHeader, Pager } from '@/components/common/states';
import { formatDuration, humanize } from '@/utils/format';
import type { ChannelType, Delivery, NotificationChannel } from '@/types';
import { When } from '@/components/common/When';

const ICON: Record<ChannelType, React.ComponentType<{ className?: string }>> = { EMAIL: Mail, SLACK: Hash, WEBHOOK: Webhook };

export const channelSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  type: z.enum(['EMAIL', 'SLACK', 'WEBHOOK']),
  recipients: z.string().optional(),
  webhookUrl: z.string().max(2048).optional(),
  secret: z.string().max(256).optional(),
  minSeverity: z.enum(['INFO', 'WARNING', 'MAJOR', 'CRITICAL']),
  monitorIds: z.array(z.string()),
  notifyOnOpen: z.boolean(),
  notifyOnResolve: z.boolean(),
  notifyOnEscalation: z.boolean(),
  cooldownSeconds: z.coerce.number().int().min(0).max(86400),
  enabled: z.boolean(),
});
type ChannelForm = z.infer<typeof channelSchema>;
const DEFAULTS: ChannelForm = {
  name: '', type: 'EMAIL', recipients: '', webhookUrl: '', secret: '', minSeverity: 'WARNING', monitorIds: [],
  notifyOnOpen: true, notifyOnResolve: true, notifyOnEscalation: true, cooldownSeconds: 300, enabled: true,
};

const deliveryVariant = (s: Delivery['status']) => (s === 'SENT' ? 'up' : s === 'FAILED' ? 'down' : s === 'SUPPRESSED' ? 'paused' : 'pending');

export function AlertChannelsPage() {
  const { can } = useAuth();
  const { pollInterval } = useRealtime();
  const qc = useQueryClient();
  const [editing, setEditing] = React.useState<NotificationChannel | 'new' | null>(null);
  const [page, setPage] = React.useState(0);
  const [status, setStatus] = React.useState('');
  const [channelFilter, setChannelFilter] = React.useState('');
  const [detail, setDetail] = React.useState<Delivery | null>(null);
  const channels = useQuery({ queryKey: ['channels'], queryFn: notificationApi.channels });
  const deliveries = useQuery({
    queryKey: ['deliveries', page, status, channelFilter],
    queryFn: () => notificationApi.deliveries({ page, size: 25, status: status || undefined, channelId: channelFilter || undefined }),
    refetchInterval: pollInterval || 15000,
  });

  const test = async (c: NotificationChannel) => {
    const id = toast.loading(`Sending test to ${c.name}…`);
    try {
      const r = await notificationApi.test(c.id);
      if (r.delivered) toast.success('Test notification delivered', { id });
      else toast.error(`Delivery failed: ${r.error ?? r.status}`, { id });
      qc.invalidateQueries({ queryKey: ['deliveries'] });
    } catch (e) { toast.error(errorMessage(e), { id }); }
  };
  const remove = async (c: NotificationChannel) => {
    try { await notificationApi.remove(c.id); toast.success('Channel deleted'); qc.invalidateQueries({ queryKey: ['channels'] }); } catch (e) { toast.error(errorMessage(e)); }
  };
  const retry = async (d: Delivery) => {
    try { await notificationApi.retry(d.id); toast.success('Queued for redelivery'); qc.invalidateQueries({ queryKey: ['deliveries'] }); } catch (e) { toast.error(errorMessage(e)); }
  };

  return (
    <div>
      <PageHeader title="Alert channels" description="Where incident, recovery and escalation notifications are delivered. Secrets are encrypted and never shown again."
        actions={can('ADMIN') && <Button onClick={() => setEditing('new')}><Plus /> Add channel</Button>} />
      {channels.isError ? <ErrorState error={channels.error} onRetry={() => channels.refetch()} /> : !channels.data ? <LoadingRows rows={3} /> :
        channels.data.length === 0 ? (
          <EmptyState icon={BellRing} title="No alert channels" description="Add an email list, Slack incoming webhook or HTTP webhook. In-app notifications are always on."
            action={can('ADMIN') && <Button onClick={() => setEditing('new')}><Plus /> Add channel</Button>} />
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {channels.data.map((c) => {
              const Icon = ICON[c.type];
              return (
                <Card key={c.id}>
                  <CardHeader>
                    <div className="flex items-center gap-3">
                      <div className="rounded-md border bg-muted/40 p-2"><Icon className="h-4 w-4" /></div>
                      <div>
                        <CardTitle className="flex items-center gap-2">{c.name} {!c.enabled && <Badge variant="paused">Disabled</Badge>}</CardTitle>
                        <CardDescription className="font-mono">{c.configHint}</CardDescription>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent>
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      <Badge variant="outline">≥ {c.minSeverity.toLowerCase()}</Badge>
                      {c.notifyOnOpen && <Badge variant="outline">opened</Badge>}
                      {c.notifyOnResolve && <Badge variant="outline">resolved</Badge>}
                      {c.notifyOnEscalation && <Badge variant="outline">escalation</Badge>}
                      <Badge variant="outline">cooldown {formatDuration(c.cooldownSeconds)}</Badge>
                      <Badge variant="outline">{c.monitorIds.length ? `${c.monitorIds.length} monitor(s)` : 'all monitors'}</Badge>
                    </div>
                    <div className="mt-3 flex gap-2">
                      {can('MEMBER') && <Button size="sm" variant="outline" onClick={() => test(c)} aria-label={`Send test notification to ${c.name}`}><Send /> Test</Button>}
                      {can('ADMIN') && <Button size="sm" variant="ghost" onClick={() => setEditing(c)} aria-label={`Edit ${c.name}`}><Pencil /> Edit</Button>}
                      {can('ADMIN') && (
                        <ConfirmDialog title={`Delete ${c.name}?`} description="Delivery history is kept; future alerts will no longer be sent here." confirmLabel="Delete"
                          onConfirm={() => remove(c)} trigger={<Button size="sm" variant="ghost" aria-label={`Delete ${c.name}`}><Trash2 /></Button>} />
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}

      <div className="mb-3 mt-6 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Delivery history</h2>
        <div className="flex flex-wrap gap-2">
          <Select className="h-8 w-44 text-xs" value={channelFilter} onChange={(e) => { setChannelFilter(e.target.value); setPage(0); }} aria-label="Delivery channel filter">
            <option value="">All channels</option>
            {channels.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <Select className="h-8 w-40 text-xs" value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }} aria-label="Delivery status filter">
            <option value="">All statuses</option>
            {['PENDING', 'SENDING', 'SENT', 'FAILED', 'SUPPRESSED'].map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
          </Select>
        </div>
      </div>
      <Card>
        <CardContent className="pt-4">
          {deliveries.isError ? <ErrorState error={deliveries.error} onRetry={() => deliveries.refetch()} /> : !deliveries.data ? <LoadingRows /> :
            deliveries.data.content.length === 0 ? <EmptyState title="No deliveries yet" /> : (
              <>
                <Table>
                  <THead><TR><TH>Time</TH><TH>Channel</TH><TH>Event</TH><TH>Subject</TH><TH>Status</TH><TH>Attempts</TH><TH>Error</TH><TH /></TR></THead>
                  <TBody>
                    {deliveries.data.content.map((d) => (
                      <TR key={d.id}>
                        <TD className="whitespace-nowrap text-xs"><When iso={d.createdAt} /></TD>
                        <TD className="text-xs">{d.channelName ?? '—'}</TD>
                        <TD className="text-xs">{humanize(d.eventType)}</TD>
                        <TD className="max-w-xs truncate text-xs" title={d.subject}>{d.subject}</TD>
                        <TD><Badge variant={deliveryVariant(d.status)}>{d.status}</Badge></TD>
                        <TD className="tabular text-xs">{d.attempts}/{d.maxAttempts}</TD>
                        <TD className="max-w-[16rem] text-xs text-muted-foreground">
                          {d.lastError ? (
                            <button type="button" className="block max-w-full truncate text-left hover:text-foreground hover:underline" onClick={() => setDetail(d)} title="Show delivery details">{d.lastError}</button>
                          ) : '—'}
                          {d.status === 'FAILED' && d.nextAttemptAt && <span className="block text-[11px]">next retry <When iso={d.nextAttemptAt} /></span>}
                        </TD>
                        <TD>{d.status === 'FAILED' && can('MEMBER') && <Button size="sm" variant="ghost" onClick={() => retry(d)}><RotateCw /> Retry</Button>}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
                <Pager page={deliveries.data.page} totalPages={deliveries.data.totalPages} onChange={setPage} />
              </>
            )}
        </CardContent>
      </Card>
      <ChannelDialog editing={editing} onClose={() => setEditing(null)} />
      <Dialog open={detail !== null} onOpenChange={(o) => !o && setDetail(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delivery details</DialogTitle>
            <DialogDescription>{detail?.subject}</DialogDescription>
          </DialogHeader>
          {detail && (
            <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-2 text-sm">
              <dt className="text-muted-foreground">Channel</dt><dd>{detail.channelName ?? '—'}</dd>
              <dt className="text-muted-foreground">Event</dt><dd>{humanize(detail.eventType)}</dd>
              <dt className="text-muted-foreground">Status</dt><dd><Badge variant={deliveryVariant(detail.status)}>{detail.status}</Badge></dd>
              <dt className="text-muted-foreground">Attempts</dt><dd className="tabular">{detail.attempts} of {detail.maxAttempts}</dd>
              <dt className="text-muted-foreground">Created</dt><dd><When iso={detail.createdAt} /></dd>
              <dt className="text-muted-foreground">Sent</dt><dd><When iso={detail.sentAt} /></dd>
              <dt className="text-muted-foreground">Next attempt</dt><dd>{detail.nextAttemptAt ? <When iso={detail.nextAttemptAt} /> : detail.status === 'FAILED' ? 'none (retries exhausted)' : '—'}</dd>
              <dt className="text-muted-foreground">Last error</dt><dd className="break-words font-mono text-xs">{detail.lastError ?? '—'}</dd>
            </dl>
          )}
          <DialogFooter>
            {detail?.status === 'FAILED' && can('MEMBER') && <Button variant="outline" onClick={() => { void retry(detail); setDetail(null); }}><RotateCw /> Retry now</Button>}
            <Button variant="ghost" onClick={() => setDetail(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ChannelDialog({ editing, onClose }: { editing: NotificationChannel | 'new' | null; onClose: () => void }) {
  const qc = useQueryClient();
  const existing = editing && editing !== 'new' ? editing : null;
  const monitors = useQuery({ queryKey: ['monitors', 'all-names'], queryFn: () => monitorApi.list({ size: 100, sort: 'name,asc' }), enabled: !!editing });
  const { register, handleSubmit, reset, watch, setValue, formState: { errors, isSubmitting } } = useForm<z.input<typeof channelSchema>, unknown, ChannelForm>({ resolver: zodResolver(channelSchema), defaultValues: DEFAULTS });
  React.useEffect(() => {
    if (!editing) return;
    reset(existing ? { ...DEFAULTS, ...existing, recipients: '', webhookUrl: '', secret: '' } : DEFAULTS);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const type = watch('type');
  const selected = watch('monitorIds');

  const submit = handleSubmit(async (v) => {
    const recipients = (v.recipients ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
    const hasConfig = recipients.length > 0 || !!v.webhookUrl;
    if (!existing && !hasConfig) { toast.error(v.type === 'EMAIL' ? 'Add at least one recipient' : 'Webhook URL is required'); return; }
    const body = {
      name: v.name, type: v.type, minSeverity: v.minSeverity, monitorIds: v.monitorIds,
      notifyOnOpen: v.notifyOnOpen, notifyOnResolve: v.notifyOnResolve, notifyOnEscalation: v.notifyOnEscalation,
      cooldownSeconds: v.cooldownSeconds, enabled: v.enabled,
      config: hasConfig ? { recipients: v.type === 'EMAIL' ? recipients : null, webhookUrl: v.type !== 'EMAIL' ? v.webhookUrl : null, secret: v.secret || null } : null,
    };
    try {
      if (existing) await notificationApi.update(existing.id, body);
      else await notificationApi.create(body);
      toast.success(existing ? 'Channel updated' : 'Channel created');
      qc.invalidateQueries({ queryKey: ['channels'] });
      onClose();
    } catch (e) { toast.error(errorMessage(e)); }
  });

  return (
    <Dialog open={!!editing} onOpenChange={(o) => !o && onClose()}>
      <DialogContent wide>
        <DialogHeader>
          <DialogTitle>{existing ? `Edit ${existing.name}` : 'Add alert channel'}</DialogTitle>
          <DialogDescription>
            {existing ? `Current destination: ${existing.configHint}. Leave destination fields empty to keep it.` : 'Destinations are encrypted at rest and only shown masked.'}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="max-h-[65vh] space-y-4 overflow-y-auto pr-1" noValidate>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Name" error={errors.name?.message}><Input {...register('name')} /></Field>
            <Field label="Type">
              <Select {...register('type')} disabled={!!existing}>
                <option value="EMAIL">Email</option><option value="SLACK">Slack incoming webhook</option><option value="WEBHOOK">HTTP webhook</option>
              </Select>
            </Field>
          </div>
          {type === 'EMAIL' ? (
            <Field label="Recipients" hint="Comma or newline separated email addresses"><Input placeholder="oncall@example.com, sre@example.com" {...register('recipients')} /></Field>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              <Field label={type === 'SLACK' ? 'Slack webhook URL' : 'Webhook URL'} hint="SSRF-validated on every delivery">
                <Input placeholder={type === 'SLACK' ? 'https://hooks.slack.com/services/…' : 'https://example.com/alerts'} {...register('webhookUrl')} />
              </Field>
              {type === 'WEBHOOK' && <Field label="Signing secret (optional)" hint="Sent as X-SentinelOps-Signature HMAC"><Input type="password" autoComplete="new-password" {...register('secret')} /></Field>}
            </div>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Minimum severity">
              <Select {...register('minSeverity')}>{['INFO', 'WARNING', 'MAJOR', 'CRITICAL'].map((x) => <option key={x}>{x}</option>)}</Select>
            </Field>
            <Field label="Cooldown (seconds)" error={errors.cooldownSeconds?.message} hint="Suppresses repeat alerts for the same monitor and event"><Input type="number" {...register('cooldownSeconds')} /></Field>
          </div>
          <div className="flex flex-wrap gap-5">
            <Checkbox label="Incident opened" {...register('notifyOnOpen')} />
            <Checkbox label="Resolved / recovered" {...register('notifyOnResolve')} />
            <Checkbox label="Escalations" {...register('notifyOnEscalation')} />
            <Checkbox label="Enabled" {...register('enabled')} />
          </div>
          <fieldset>
            <legend className="mb-1 text-xs font-medium text-muted-foreground">Route only these monitors (none selected = all monitors)</legend>
            <div className="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2 sm:grid-cols-2">
              {(monitors.data?.content ?? []).map((m) => (
                <Checkbox key={m.id} label={m.name} checked={selected.includes(m.id)}
                  onChange={() => setValue('monitorIds', selected.includes(m.id) ? selected.filter((x) => x !== m.id) : [...selected, m.id])} />
              ))}
              {monitors.data?.content.length === 0 && <span className="text-xs text-muted-foreground">No monitors yet.</span>}
            </div>
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={isSubmitting}>{existing ? 'Save' : 'Create channel'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
