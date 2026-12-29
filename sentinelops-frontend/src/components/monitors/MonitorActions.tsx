import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Copy, FlaskConical, MoreHorizontal, Pause, Pencil, Play, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import * as React from 'react';
import { monitorApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { Dropdown, DropdownContent, DropdownItem, DropdownSeparator, DropdownTrigger } from '@/components/ui/dropdown';
import { Button } from '@/components/ui/button';
import type { MonitorSummary } from '@/types';
import { formatMs } from '@/utils/format';

export function MonitorActions({ monitor }: { monitor: Pick<MonitorSummary, 'id' | 'name' | 'active'> }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['monitors'] });
    qc.invalidateQueries({ queryKey: ['monitor', monitor.id] });
    qc.invalidateQueries({ queryKey: ['checks', monitor.id] });
  };
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
      refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };
  if (!can('MEMBER')) return null;
  return (
    <>
      <Dropdown>
        <DropdownTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`Actions for ${monitor.name}`} onClick={(e) => e.stopPropagation()}><MoreHorizontal /></Button>
        </DropdownTrigger>
        <DropdownContent align="end" onClick={(e) => e.stopPropagation()}>
          <DropdownItem onSelect={() => navigate(`/monitors/${monitor.id}/edit`)}><Pencil /> Edit</DropdownItem>
          <DropdownItem onSelect={() => run(async () => {
            const r = await monitorApi.test(monitor.id);
            toast[r.result === 'FAILURE' ? 'error' : 'success'](`Test ${r.result}: ${r.httpStatus ? `HTTP ${r.httpStatus}` : r.failureType} in ${formatMs(r.responseTimeMs)}`);
          }, 'Test completed')}><FlaskConical /> Test now</DropdownItem>
          {monitor.active
            ? <DropdownItem onSelect={() => run(() => monitorApi.pause(monitor.id), 'Monitor paused')}><Pause /> Pause</DropdownItem>
            : <DropdownItem onSelect={() => run(() => monitorApi.resume(monitor.id), 'Monitor resumed')}><Play /> Resume</DropdownItem>}
          <DropdownItem onSelect={() => run(async () => {
            const m = await monitorApi.duplicate(monitor.id);
            navigate(`/monitors/${m.id}/edit`);
          }, 'Monitor duplicated (paused)')}><Copy /> Duplicate</DropdownItem>
          {can('ADMIN') && (
            <>
              <DropdownSeparator />
              <DropdownItem className="text-destructive focus:text-destructive" onSelect={() => setConfirmOpen(true)}><Trash2 /> Delete</DropdownItem>
            </>
          )}
        </DropdownContent>
      </Dropdown>
      <AlertDialog.Root open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
          <AlertDialog.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-lg border bg-popover p-6 shadow-2xl">
            <AlertDialog.Title className="text-base font-semibold">Delete {monitor.name}?</AlertDialog.Title>
            <AlertDialog.Description className="mt-2 text-sm text-muted-foreground">
              This permanently deletes the monitor together with its check history and incidents.
            </AlertDialog.Description>
            <div className="mt-5 flex justify-end gap-2">
              <AlertDialog.Cancel asChild><Button variant="outline">Cancel</Button></AlertDialog.Cancel>
              <Button variant="destructive" onClick={() => run(async () => {
                await monitorApi.remove(monitor.id);
                setConfirmOpen(false);
                navigate('/monitors');
              }, 'Monitor deleted')}>Delete monitor</Button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </>
  );
}
