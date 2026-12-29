import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, Wrench } from 'lucide-react';
import { toast } from 'sonner';
import { maintenanceApi, monitorApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Field, Input, Select } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, PageHeader } from '@/components/common/states';
import { When } from '@/components/common/When';
import { viewerTimeZone } from '@/utils/format';

function toLocalInput(d: Date) {
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
}

export function MaintenancePage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const windows = useQuery({ queryKey: ['maintenance'], queryFn: maintenanceApi.list, refetchInterval: 30000 });
  const monitors = useQuery({ queryKey: ['monitors', 'all-names'], queryFn: () => monitorApi.list({ size: 100, sort: 'name,asc' }) });
  const [title, setTitle] = React.useState('');
  const [monitorId, setMonitorId] = React.useState('');
  const [startsAt, setStartsAt] = React.useState('');
  const [endsAt, setEndsAt] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  const openDialog = () => {
    const now = new Date();
    setTitle(''); setMonitorId('');
    setStartsAt(toLocalInput(now)); setEndsAt(toLocalInput(new Date(now.getTime() + 3600_000)));
    setOpen(true);
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (new Date(endsAt) <= new Date(startsAt)) { toast.error('End must be after start'); return; }
    setSaving(true);
    try {
      await maintenanceApi.create({ title, monitorId: monitorId || null, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString() });
      toast.success('Maintenance window scheduled');
      qc.invalidateQueries({ queryKey: ['maintenance'] });
      setOpen(false);
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  return (
    <div>
      <PageHeader title="Maintenance windows" description="Checks keep running during maintenance, but no incidents, alerts or recovery actions are triggered."
        actions={can('MEMBER') && <Button onClick={openDialog}><Plus /> Schedule maintenance</Button>} />
      <Card>
        <CardContent className="pt-4">
          {windows.isError ? <ErrorState error={windows.error} onRetry={() => windows.refetch()} /> : !windows.data ? <LoadingRows rows={3} /> :
            windows.data.length === 0 ? <EmptyState icon={Wrench} title="No maintenance windows" description="Schedule one before planned deploys to suppress alert noise." /> : (
              <Table>
                <THead><TR><TH>Title</TH><TH>Scope</TH><TH>Starts</TH><TH>Ends</TH><TH>State</TH><TH /></TR></THead>
                <TBody>
                  {windows.data.map((w) => {
                    const state = w.active ? 'Active' : new Date(w.endsAt) < new Date() ? 'Finished' : 'Scheduled';
                    return (
                      <TR key={w.id}>
                        <TD className="font-medium">{w.title}</TD>
                        <TD className="text-xs">{w.monitorName ?? 'All monitors'}</TD>
                        <TD className="text-xs"><When iso={w.startsAt} /></TD>
                        <TD className="text-xs"><When iso={w.endsAt} /></TD>
                        <TD><Badge variant={state === 'Active' ? 'pending' : state === 'Finished' ? 'paused' : 'outline'}>{state}</Badge></TD>
                        <TD>{can('MEMBER') && (
                          <ConfirmDialog title="Delete maintenance window?" description={w.title} confirmLabel="Delete"
                            onConfirm={async () => { try { await maintenanceApi.remove(w.id); qc.invalidateQueries({ queryKey: ['maintenance'] }); } catch (e) { toast.error(errorMessage(e)); } }}
                            trigger={<Button size="icon" variant="ghost" aria-label={`Delete ${w.title}`}><Trash2 /></Button>} />
                        )}</TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            )}
        </CardContent>
      </Card>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Schedule maintenance</DialogTitle><DialogDescription>Times are in your time zone ({viewerTimeZone()}).</DialogDescription></DialogHeader>
          <form onSubmit={save} className="space-y-3">
            <Field label="Title"><Input required maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Database upgrade" /></Field>
            <Field label="Scope">
              <Select value={monitorId} onChange={(e) => setMonitorId(e.target.value)}>
                <option value="">All monitors</option>
                {(monitors.data?.content ?? []).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Starts"><Input type="datetime-local" required value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></Field>
              <Field label="Ends"><Input type="datetime-local" required value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></Field>
            </div>
            <DialogFooter><Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button><Button type="submit" loading={saving}>Schedule</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
