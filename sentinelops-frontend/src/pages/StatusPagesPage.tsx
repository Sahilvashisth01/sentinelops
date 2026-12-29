import * as React from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Globe, Megaphone, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { monitorApi, statusPageApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox, Field, Input, Select, Textarea } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState, ErrorState, LoadingRows, PageHeader } from '@/components/common/states';
import { Logo } from '@/components/layout/AppShell';
import { formatPercent, humanize } from '@/utils/format';
import type { MonitorStatus, PublicStatus, StatusPage } from '@/types';
import { StatusBadge } from '@/components/common/status';
import { When } from '@/components/common/When';

export function StatusPagesPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [editing, setEditing] = React.useState<StatusPage | 'new' | null>(null);
  const [announcing, setAnnouncing] = React.useState<StatusPage | null>(null);
  const pages = useQuery({ queryKey: ['status-pages'], queryFn: statusPageApi.list });
  const refresh = () => qc.invalidateQueries({ queryKey: ['status-pages'] });

  return (
    <div>
      <PageHeader title="Status pages" description="Public pages that show service health and announcements. They never expose URLs, configuration or credentials."
        actions={can('ADMIN') && <Button onClick={() => setEditing('new')}><Plus /> New status page</Button>} />
      {pages.isError ? <ErrorState error={pages.error} onRetry={() => pages.refetch()} /> : !pages.data ? <LoadingRows rows={3} /> :
        pages.data.length === 0 ? (
          <EmptyState icon={Globe} title="No status pages" description="Publish a status page so your users can see service health without contacting support."
            action={can('ADMIN') && <Button onClick={() => setEditing('new')}><Plus /> New status page</Button>} />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {pages.data.map((p) => (
              <Card key={p.id}>
                <CardHeader>
                  <div>
                    <CardTitle className="flex items-center gap-2">{p.title} <Badge variant={p.published ? 'up' : 'paused'}>{p.published ? 'Published' : 'Draft'}</Badge></CardTitle>
                    <CardDescription className="font-mono">/status/{p.slug}</CardDescription>
                  </div>
                  <div className="flex gap-1">
                    <Button variant="outline" size="sm" asChild><Link to={`/status/${p.slug}`} target="_blank"><ExternalLink /> View</Link></Button>
                    {can('ADMIN') && <Button variant="ghost" size="icon" aria-label={`Edit ${p.title}`} onClick={() => setEditing(p)}><Pencil /></Button>}
                    {can('ADMIN') && (
                      <ConfirmDialog title={`Delete ${p.title}?`} description="The public URL will stop working immediately." confirmLabel="Delete"
                        onConfirm={async () => { try { await statusPageApi.remove(p.id); toast.success('Status page deleted'); refresh(); } catch (e) { toast.error(errorMessage(e)); } }}
                        trigger={<Button variant="ghost" size="icon" aria-label={`Delete ${p.title}`}><Trash2 /></Button>} />
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="space-y-1.5">
                    {p.components.length === 0 && <p className="text-sm text-muted-foreground">No components selected.</p>}
                    {p.components.map((c) => (
                      <div key={c.monitorId} className="flex items-center justify-between text-sm">
                        <span>{c.displayName} <span className="text-xs text-muted-foreground">({c.monitorName})</span></span>
                        {c.status && <StatusBadge status={c.status as MonitorStatus} />}
                      </div>
                    ))}
                  </div>
                  <div className="border-t pt-3">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-medium text-muted-foreground">Announcements</span>
                      {can('MEMBER') && <Button size="sm" variant="ghost" onClick={() => setAnnouncing(p)}><Megaphone /> Announce</Button>}
                    </div>
                    {p.announcements.length === 0 ? <p className="text-xs text-muted-foreground">None</p> : p.announcements.map((a) => (
                      <div key={a.id} className="mb-1.5 flex items-start justify-between gap-2 rounded-md border p-2 text-xs">
                        <div>
                          <Badge variant={a.kind === 'INCIDENT' ? 'down' : a.kind === 'MAINTENANCE' ? 'pending' : 'outline'}>{a.kind}</Badge>{' '}
                          <span className="font-medium">{a.title}</span>
                          <div className="text-muted-foreground"><When iso={a.startsAt} />{a.endsAt ? <> → <When iso={a.endsAt} /></> : null}</div>
                        </div>
                        {can('MEMBER') && (
                          <Button size="icon" variant="ghost" aria-label={`Remove ${a.title}`}
                            onClick={async () => { try { await statusPageApi.removeAnnouncement(p.id, a.id); refresh(); } catch (e) { toast.error(errorMessage(e)); } }}>
                            <Trash2 />
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      <PageDialog editing={editing} onClose={() => setEditing(null)} />
      <AnnouncementDialog page={announcing} onClose={() => setAnnouncing(null)} />
    </div>
  );
}

function PageDialog({ editing, onClose }: { editing: StatusPage | 'new' | null; onClose: () => void }) {
  const qc = useQueryClient();
  const existing = editing && editing !== 'new' ? editing : null;
  const monitors = useQuery({ queryKey: ['monitors', 'all-names'], queryFn: () => monitorApi.list({ size: 100, sort: 'name,asc' }), enabled: !!editing });
  const [title, setTitle] = React.useState('');
  const [slug, setSlug] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [published, setPublished] = React.useState(true);
  const [components, setComponents] = React.useState<{ monitorId: string; displayName: string }[]>([]);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!editing) return;
    setTitle(existing?.title ?? '');
    setSlug(existing?.slug ?? '');
    setDescription(existing?.description ?? '');
    setPublished(existing?.published ?? true);
    setComponents(existing?.components.map((c) => ({ monitorId: c.monitorId, displayName: c.displayName })) ?? []);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (id: string, name: string) =>
    setComponents((cs) => (cs.some((c) => c.monitorId === id) ? cs.filter((c) => c.monitorId !== id) : [...cs, { monitorId: id, displayName: name }]));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const body = { title, slug, description: description || null, published, components };
      if (existing) await statusPageApi.update(existing.id, body);
      else await statusPageApi.create(body);
      toast.success(existing ? 'Status page updated' : 'Status page created');
      qc.invalidateQueries({ queryKey: ['status-pages'] });
      onClose();
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  return (
    <Dialog open={!!editing} onOpenChange={(o) => !o && onClose()}>
      <DialogContent wide>
        <DialogHeader><DialogTitle>{existing ? 'Edit status page' : 'New status page'}</DialogTitle><DialogDescription>Only display names, health and uptime are public.</DialogDescription></DialogHeader>
        <form onSubmit={save} className="space-y-4">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Title"><Input required maxLength={120} value={title} onChange={(e) => { setTitle(e.target.value); if (!existing) setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)); }} /></Field>
            <Field label="Slug" hint="Lowercase letters, digits and dashes"><Input required minLength={3} maxLength={60} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={slug} onChange={(e) => setSlug(e.target.value)} /></Field>
          </div>
          <Field label="Description"><Textarea rows={2} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
          <Checkbox label="Published (publicly reachable)" checked={published} onChange={(e) => setPublished(e.target.checked)} />
          <fieldset>
            <legend className="mb-1 text-xs font-medium text-muted-foreground">Components</legend>
            <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border p-2">
              {(monitors.data?.content ?? []).map((m) => {
                const c = components.find((x) => x.monitorId === m.id);
                return (
                  <div key={m.id} className="flex items-center gap-2">
                    <Checkbox label={m.name} checked={!!c} onChange={() => toggle(m.id, m.name)} className="w-48 shrink-0" />
                    {c && <Input className="h-8 text-xs" aria-label={`Public name for ${m.name}`} value={c.displayName} maxLength={120}
                      onChange={(e) => setComponents((cs) => cs.map((x) => (x.monitorId === m.id ? { ...x, displayName: e.target.value } : x)))} />}
                  </div>
                );
              })}
              {monitors.data?.content.length === 0 && <span className="text-xs text-muted-foreground">Create monitors first.</span>}
            </div>
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={saving}>{existing ? 'Save' : 'Create'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AnnouncementDialog({ page, onClose }: { page: StatusPage | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [kind, setKind] = React.useState('MAINTENANCE');
  const [title, setTitle] = React.useState('');
  const [body, setBody] = React.useState('');
  const [startsAt, setStartsAt] = React.useState('');
  const [endsAt, setEndsAt] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  React.useEffect(() => { if (page) { setTitle(''); setBody(''); setStartsAt(''); setEndsAt(''); } }, [page]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!page) return;
    setSaving(true);
    try {
      await statusPageApi.announce(page.id, {
        kind, title, body,
        startsAt: startsAt ? new Date(startsAt).toISOString() : null,
        endsAt: endsAt ? new Date(endsAt).toISOString() : null,
      });
      toast.success('Announcement published');
      qc.invalidateQueries({ queryKey: ['status-pages'] });
      onClose();
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };
  return (
    <Dialog open={!!page} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>New announcement</DialogTitle><DialogDescription>Shown on {page?.title}.</DialogDescription></DialogHeader>
        <form onSubmit={save} className="space-y-3">
          <Field label="Kind"><Select value={kind} onChange={(e) => setKind(e.target.value)}><option value="MAINTENANCE">Maintenance</option><option value="INCIDENT">Incident</option><option value="INFO">Information</option></Select></Field>
          <Field label="Title"><Input required maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
          <Field label="Message"><Textarea required maxLength={2000} rows={3} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Starts (optional)"><Input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></Field>
            <Field label="Ends (optional)"><Input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></Field>
          </div>
          <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" loading={saving}>Publish</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const OVERALL: Record<PublicStatus['overallStatus'], { label: string; cls: string }> = {
  OPERATIONAL: { label: 'All systems operational', cls: 'bg-status-up/10 border-status-up/30 text-status-up' },
  DEGRADED: { label: 'Degraded performance', cls: 'bg-status-degraded/10 border-status-degraded/30 text-status-degraded' },
  MAJOR_OUTAGE: { label: 'Major outage', cls: 'bg-status-down/10 border-status-down/30 text-status-down' },
  MAINTENANCE: { label: 'Under maintenance', cls: 'bg-status-pending/10 border-status-pending/30 text-status-pending' },
};

const COMPONENT_LABEL: Record<string, string> = { OPERATIONAL: 'Operational', DEGRADED: 'Degraded', OUTAGE: 'Outage', MAINTENANCE: 'Maintenance', UNKNOWN: 'Unknown' };

const HISTORY_DAYS = 90;

/** Pads the API's per-day uptime (days with data only) to a fixed 90-day bar, oldest first. */
function last90Days(days: { date: string; uptime: number | null }[]) {
  const byDay = new Map(days.map((d) => [d.date.slice(0, 10), d.uptime]));
  const today = new Date();
  return Array.from({ length: HISTORY_DAYS }, (_, i) => {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (HISTORY_DAYS - 1 - i)));
    const key = d.toISOString().slice(0, 10);
    return { date: key, uptime: byDay.has(key) ? (byDay.get(key) ?? null) : null };
  });
}

function dayColor(u: number | null) {
  if (u === null) return 'bg-muted';
  if (u >= 0.999) return 'bg-status-up';
  if (u >= 0.99) return 'bg-status-up/60';
  if (u >= 0.95) return 'bg-status-degraded';
  return 'bg-status-down';
}

/** Public, unauthenticated status page. Renders only data from /api/public/status/{slug}. */
export function PublicStatusPage() {
  const { slug = '' } = useParams();
  const q = useQuery({ queryKey: ['public-status', slug], queryFn: () => statusPageApi.publicStatus(slug), refetchInterval: 60000, retry: false });
  return (
    <div className="min-h-screen bg-background">
      <div className="mx-auto max-w-3xl px-4 py-10">
        {q.isError ? <ErrorState error={q.error} /> : !q.data ? <div className="space-y-4"><Skeleton className="h-10" /><Skeleton className="h-64" /></div> : (
          <PublicStatusView s={q.data} />
        )}
        <div className="mt-10 flex items-center justify-center gap-2 text-xs text-muted-foreground"><span>Powered by</span><Logo /></div>
      </div>
    </div>
  );
}

function PublicStatusView({ s }: { s: PublicStatus }) {
  const o = OVERALL[s.overallStatus];
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">{s.title}</h1>
      {s.description && <p className="mt-1 text-sm text-muted-foreground">{s.description}</p>}
      <div className={`mt-6 rounded-lg border px-4 py-3 text-sm font-medium ${o.cls}`} data-testid="overall-status">{o.label}</div>

      {s.announcements.map((a) => (
        <div key={a.id} className="mt-3 rounded-lg border p-4">
          <div className="flex items-center gap-2"><Badge variant={a.kind === 'INCIDENT' ? 'down' : a.kind === 'MAINTENANCE' ? 'pending' : 'outline'}>{humanize(a.kind)}</Badge><span className="font-medium">{a.title}</span></div>
          <p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{a.body}</p>
          <p className="mt-1 text-xs text-muted-foreground"><When iso={a.startsAt} />{a.endsAt ? <> → <When iso={a.endsAt} /></> : null}</p>
        </div>
      ))}

      <div className="mt-6 divide-y rounded-lg border">
        {s.components.map((c) => (
          <div key={c.name} className="p-4">
            <div className="flex items-center justify-between">
              <span className="font-medium">{c.name}</span>
              <span className={`text-sm ${c.status === 'OPERATIONAL' ? 'text-status-up' : c.status === 'OUTAGE' ? 'text-status-down' : c.status === 'DEGRADED' ? 'text-status-degraded' : 'text-muted-foreground'}`}>
                {COMPONENT_LABEL[c.status] ?? humanize(c.status)}
              </span>
            </div>
            <div className="mt-2 flex h-7 gap-[2px]" aria-label={`${c.name} daily uptime`}>
              {last90Days(c.days).map((d) => <span key={d.date} title={`${d.date}: ${d.uptime === null ? 'no data' : formatPercent(d.uptime, 2)}`} className={`flex-1 rounded-sm ${dayColor(d.uptime)}`} />)}
            </div>
            <div className="mt-1 flex justify-between text-[11px] text-muted-foreground"><span>{HISTORY_DAYS} days ago</span><span>{formatPercent(c.uptime90d, 2)} uptime</span><span>Today</span></div>
          </div>
        ))}
        {s.components.length === 0 && <p className="p-4 text-sm text-muted-foreground">No components.</p>}
      </div>

      {(s.activeIncidents.length > 0 || s.pastIncidents.length > 0) && (
        <div className="mt-8">
          <h2 className="mb-3 text-sm font-semibold">Incidents</h2>
          <div className="space-y-2">
            {[...s.activeIncidents, ...s.pastIncidents].map((i, idx) => (
              <div key={idx} className="rounded-md border p-3 text-sm">
                <div className="flex items-center justify-between"><span className="font-medium">{i.title}</span><Badge variant={i.resolvedAt ? 'up' : 'down'}>{i.resolvedAt ? 'Resolved' : humanize(i.status)}</Badge></div>
                <div className="mt-1 text-xs text-muted-foreground">{humanize(i.impact)} · <When iso={i.startedAt} />{i.resolvedAt ? <> → <When iso={i.resolvedAt} /></> : null}</div>
              </div>
            ))}
          </div>
        </div>
      )}
      <p className="mt-6 text-center text-xs text-muted-foreground">Updated <When iso={s.generatedAt} /></p>
    </>
  );
}
