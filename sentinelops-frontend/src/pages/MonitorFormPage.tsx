import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { monitorApi } from '@/services';
import { fromMonitor, toRequest } from '@/schemas/monitor';
import { MonitorFormView } from '@/components/monitors/MonitorForm';
import { ErrorState, LoadingRows, PageHeader } from '@/components/common/states';

export function MonitorCreatePage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="New monitor" description="Register an API endpoint for continuous health checks" />
      <MonitorFormView submitLabel="Create monitor" onSubmit={async (v) => {
        const m = await monitorApi.create(toRequest(v));
        qc.invalidateQueries({ queryKey: ['monitors'] });
        toast.success('Monitor created');
        navigate(`/monitors/${m.id}`);
      }} />
    </div>
  );
}

export function MonitorEditPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['monitor', id], queryFn: () => monitorApi.get(id) });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows rows={8} />;
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title={`Edit ${q.data.name}`} />
      <MonitorFormView existing={q.data} initial={fromMonitor(q.data)} submitLabel="Save changes" onSubmit={async (v) => {
        await monitorApi.update(id, toRequest(v));
        qc.invalidateQueries({ queryKey: ['monitors'] });
        qc.invalidateQueries({ queryKey: ['monitor', id] });
        toast.success('Monitor updated');
        navigate(`/monitors/${id}`);
      }} />
    </div>
  );
}
