import * as React from 'react';
import { useFieldArray, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { z } from 'zod';
import { useQuery } from '@tanstack/react-query';
import { FlaskConical, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { monitorApi, recoveryApi } from '@/services';
import { errorMessage } from '@/api/client';
import { monitorDefaults, monitorSchema, toRequest, type MonitorForm as FormValues } from '@/schemas/monitor';
import type { Monitor, TestResult } from '@/types';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox, Field, Input, Select, Textarea } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { ResultBadge } from '@/components/common/status';
import { formatMs } from '@/utils/format';

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader><div><CardTitle>{title}</CardTitle>{description && <CardDescription>{description}</CardDescription>}</div></CardHeader>
      <CardContent className="grid gap-4 md:grid-cols-2">{children}</CardContent>
    </Card>
  );
}

export function MonitorFormView({ initial, existing, onSubmit, submitLabel }: {
  initial?: FormValues;
  existing?: Monitor;
  onSubmit: (v: FormValues) => Promise<void>;
  submitLabel: string;
}) {
  const form = useForm<z.input<typeof monitorSchema>, unknown, FormValues>({ resolver: zodResolver(monitorSchema), defaultValues: initial ?? monitorDefaults, mode: 'onBlur' });
  const { register, handleSubmit, watch, formState: { errors, isSubmitting } } = form;
  const headers = useFieldArray({ control: form.control, name: 'headers' });
  const policies = useQuery({ queryKey: ['recovery', 'policies'], queryFn: recoveryApi.policies });
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<TestResult | null>(null);
  const method = watch('httpMethod');
  const authType = watch('authType');
  const secretHint = existing ? 'Leave blank to keep the stored value' : undefined;

  const runTest = async () => {
    const valid = await form.trigger();
    if (!valid) return;
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await monitorApi.testDraft(toRequest(monitorSchema.parse(form.getValues())), existing?.id));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit(async (v) => { try { await onSubmit(v); } catch (e) { toast.error(errorMessage(e)); } })} className="space-y-4" noValidate>
      <Section title="Endpoint" description="What to check. Only public http(s) endpoints are allowed.">
        <Field label="Monitor name" htmlFor="name" error={errors.name?.message}><Input id="name" placeholder="Payments API" {...register('name')} /></Field>
        <Field label="Region" htmlFor="region" error={errors.region?.message}><Input id="region" {...register('region')} /></Field>
        <Field label="URL" htmlFor="url" error={errors.url?.message} className="md:col-span-2">
          <div className="flex gap-2">
            <Select aria-label="HTTP method" className="w-28" {...register('httpMethod')}>
              <option value="GET">GET</option><option value="HEAD">HEAD</option><option value="POST">POST</option>
            </Select>
            <Input id="url" placeholder="https://api.example.com/health" className="font-mono text-[13px]" {...register('url')} />
          </div>
        </Field>
        {method === 'POST' && (
          <>
            <div className="md:col-span-2 rounded-md border border-status-degraded/30 bg-status-degraded/5 p-3 text-sm">
              <Checkbox label="This POST endpoint is a safe, idempotent health check (it never changes data)" {...register('postIsSafe')} />
              {errors.postIsSafe && <p className="mt-1 text-xs text-destructive">{errors.postIsSafe.message}</p>}
              <p className="mt-1 text-xs text-muted-foreground">POST checks are never retried automatically.</p>
            </div>
            <Field label="Request body" htmlFor="requestBody" className="md:col-span-2"><Textarea id="requestBody" className="font-mono text-xs" {...register('requestBody')} /></Field>
          </>
        )}
        <Field label="Description" htmlFor="description" className="md:col-span-2"><Input id="description" {...register('description')} /></Field>
      </Section>

      <Section title="Authentication & headers" description="Credentials are encrypted at rest and never returned by the API.">
        <Field label="Authentication" htmlFor="authType">
          <Select id="authType" {...register('authType')}>
            <option value="NONE">None</option><option value="BEARER">Bearer token</option><option value="BASIC">Basic auth</option>
            <option value="API_KEY">API key header</option><option value="CUSTOM_HEADERS">Custom headers</option>
          </Select>
        </Field>
        <div className="text-xs text-muted-foreground md:pt-6">{existing?.authHint}</div>
        {authType === 'BEARER' && <Field label="Bearer token" hint={secretHint}><Input type="password" autoComplete="off" {...register('authToken')} /></Field>}
        {authType === 'BASIC' && (
          <>
            <Field label="Username" hint={secretHint}><Input autoComplete="off" {...register('authUsername')} /></Field>
            <Field label="Password" hint={secretHint}><Input type="password" autoComplete="off" {...register('authPassword')} /></Field>
          </>
        )}
        {authType === 'API_KEY' && (
          <>
            <Field label="Header name" hint={secretHint}><Input placeholder="X-API-Key" {...register('authHeaderName')} /></Field>
            <Field label="API key" hint={secretHint}><Input type="password" autoComplete="off" {...register('authApiKey')} /></Field>
          </>
        )}
        <div className="md:col-span-2 space-y-2">
          <div className="text-xs font-medium text-muted-foreground">Request headers</div>
          {headers.fields.map((f, i) => (
            <div key={f.id} className="flex gap-2">
              <Input placeholder="Header" aria-label={`Header ${i + 1} name`} {...register(`headers.${i}.name`)} />
              <Input placeholder={existing ? '•••••• (unchanged)' : 'Value'} type="password" aria-label={`Header ${i + 1} value`} {...register(`headers.${i}.value`)} />
              <Button type="button" variant="ghost" size="icon" onClick={() => headers.remove(i)} aria-label="Remove header"><Trash2 /></Button>
            </div>
          ))}
          {errors.headers && <p className="text-xs text-destructive">Check header names</p>}
          <Button type="button" size="sm" variant="outline" onClick={() => headers.append({ name: '', value: '' })}><Plus /> Add header</Button>
        </div>
      </Section>

      <Section title="Expectations" description="When is a response considered healthy?">
        <Field label="Expected status codes" htmlFor="expectedStatusCodes" error={errors.expectedStatusCodes?.message} hint="e.g. 200-299, 2xx, 200,204">
          <Input id="expectedStatusCodes" {...register('expectedStatusCodes')} />
        </Field>
        <Field label="Max response time (ms)" htmlFor="maxResponseTimeMs" error={errors.maxResponseTimeMs?.message} hint="Slower responses count as degraded">
          <Input id="maxResponseTimeMs" type="number" {...register('maxResponseTimeMs')} />
        </Field>
        <Field label="Body must contain" htmlFor="expectedBodyContains"><Input id="expectedBodyContains" {...register('expectedBodyContains')} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="JSON path" htmlFor="expectedJsonPath" error={errors.expectedJsonPath?.message}><Input id="expectedJsonPath" placeholder="$.status" className="font-mono text-xs" {...register('expectedJsonPath')} /></Field>
          <Field label="Equals" htmlFor="expectedJsonValue"><Input id="expectedJsonValue" placeholder="ok" {...register('expectedJsonValue')} /></Field>
        </div>
      </Section>

      <Section title="Schedule & detection" description="How often to check and when to open or resolve incidents.">
        <Field label="Check interval (seconds)" htmlFor="checkIntervalSeconds" error={errors.checkIntervalSeconds?.message}>
          <Input id="checkIntervalSeconds" type="number" {...register('checkIntervalSeconds')} />
        </Field>
        <Field label="Timeout (ms)" htmlFor="timeoutMs" error={errors.timeoutMs?.message}><Input id="timeoutMs" type="number" {...register('timeoutMs')} /></Field>
        <Field label="Transport retries" htmlFor="retryCount" hint="Retries within one check (GET/HEAD only)" error={errors.retryCount?.message}>
          <Input id="retryCount" type="number" disabled={method === 'POST'} {...register('retryCount')} />
        </Field>
        <Field label="Retry delay (ms)" htmlFor="retryDelayMs"><Input id="retryDelayMs" type="number" {...register('retryDelayMs')} /></Field>
        <Field label="Failures before DOWN" htmlFor="failureThreshold" error={errors.failureThreshold?.message}><Input id="failureThreshold" type="number" {...register('failureThreshold')} /></Field>
        <Field label="Successes before recovered" htmlFor="recoveryThreshold" error={errors.recoveryThreshold?.message}><Input id="recoveryThreshold" type="number" {...register('recoveryThreshold')} /></Field>
        <Field label="Slow checks before DEGRADED" htmlFor="degradedThreshold"><Input id="degradedThreshold" type="number" {...register('degradedThreshold')} /></Field>
        <div className="flex flex-col justify-end gap-2 pb-1">
          <Checkbox label="Follow redirects (each hop is validated)" {...register('followRedirects')} />
          <Checkbox label="Active" {...register('active')} />
        </div>
      </Section>

      <Section title="Recovery" description="Optional automated recovery policy executed when an incident opens.">
        <Field label="Recovery policy" htmlFor="recoveryPolicyId">
          <Select id="recoveryPolicyId" {...register('recoveryPolicyId')}>
            <option value="">None</option>
            {policies.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </Field>
      </Section>

      <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center gap-3 border-t bg-background/90 px-1 py-3 backdrop-blur">
        <Button type="button" variant="outline" onClick={runTest} loading={testing}><FlaskConical /> Test configuration</Button>
        {testResult && (
          <div className="flex items-center gap-2 text-sm" data-testid="test-result">
            <ResultBadge result={testResult.result} />
            <span className="text-muted-foreground">
              {testResult.httpStatus ? `HTTP ${testResult.httpStatus}` : testResult.failureType} · {formatMs(testResult.responseTimeMs)}
              {testResult.message ? ` · ${testResult.message}` : ''}
            </span>
          </div>
        )}
        <div className="flex-1" />
        <Button type="submit" loading={isSubmitting}>{submitLabel}</Button>
      </div>
    </form>
  );
}
