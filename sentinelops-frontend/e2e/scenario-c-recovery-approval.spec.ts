import { expect, test } from '@playwright/test';
import { as, monitorRequest, registerAccount, setDemoMode, signIn, stack, STACK, TARGET } from './support';

/**
 * Scenario C - recovery that requires an administrator's approval, driven from the incident page:
 * 1st outage: the admin rejects -> nothing runs, the incident stays open until the service comes back by itself.
 * 2nd outage: the admin approves -> the restart webhook runs, verification checks pass, and only then is the
 * incident resolved with outcome RECOVERED.
 */
test('approval-gated recovery: reject runs nothing, approve runs, verifies and only then resolves', async ({ browser, request }) => {
  if (STACK) stack('pause-all'); // monitors left by earlier runs would react to the shared demo API
  await setDemoMode(request, 'up');
  const admin = await registerAccount(request, 'recovery');
  const tag = `c-${Date.now()}`;
  const api = as(request, admin);

  const policy = await api.post('/api/recovery/policies', {
    name: 'Approved restart',
    actions: ['RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM'],
    initialDelaySeconds: 0,
    maxAttempts: 2,
    backoffBaseSeconds: 2,
    backoffMultiplier: 2,
    maxBackoffSeconds: 10,
    cooldownSeconds: 0,
    actionTimeoutSeconds: 5,
    verificationChecks: 2,
    verificationDelaySeconds: 2,
    requiresApproval: true,
    webhookUrl: `${TARGET}/hooks/restart?tag=${tag}`,
    webhookIdempotent: false,
    minSeverity: 'WARNING',
  });
  expect(policy.status(), await policy.text()).toBe(201);
  const name = `Gated API ${Date.now()}`;
  // recoveryThreshold 6 at 10 s: ordinary checks cannot resolve the incident before the ~5 s verification does.
  const created = await api.post('/api/monitors', monitorRequest(name, { failureThreshold: 2, recoveryThreshold: 6, recoveryPolicyId: (await policy.json()).id }));
  expect(created.status()).toBe(201);
  const monitorId = (await created.json()).id as string;
  await expect.poll(async () => (await (await api.get(`/api/monitors/${monitorId}`)).json()).status, { timeout: 60_000 }).toBe('UP');

  const incidents = async () => (await (await api.get(`/api/incidents?monitorId=${monitorId}&state=all&sort=firstDetectedAt,asc`)).json()).content as { id: string; status: string }[];
  const executions = async (incidentId: string) => (await (await api.get(`/api/recovery/executions/by-incident/${incidentId}`)).json()) as { status: string; steps: { action: string; status: string; createdAt: string }[] }[];
  const restarts = async () => ((await (await request.get(`${TARGET}/admin/state`)).json()).recoveriesByTag[tag] ?? 0) as number;

  const page = await signIn(browser, admin.email);

  // ---- outage 1: reject
  await setDemoMode(request, 'down');
  await expect.poll(async () => (await incidents()).length, { timeout: 90_000 }).toBe(1);
  const first = (await incidents())[0]!;
  await page.goto(`/incidents/${first.id}`);
  await expect(page.getByText('Automated recovery')).toBeVisible();
  await expect(page.getByText('Pending approval')).toBeVisible({ timeout: 30_000 });
  const restartsBefore = await restarts();
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByText('Recovery rejected')).toBeVisible();
  await expect(page.getByText('Rejected', { exact: true })).toBeVisible();
  expect((await executions(first.id)).map((x) => x.status)).toEqual(['REJECTED']);
  // nothing runs: the service stays down and the incident open
  await page.waitForTimeout(8000);
  expect(await restarts()).toBe(restartsBefore);
  expect((await incidents())[0]!.status).not.toBe('RESOLVED');
  expect((await (await api.get(`/api/monitors/${monitorId}`)).json()).status).toBe('DOWN');
  // the service comes back by itself; ordinary checks resolve the incident (no recovery outcome)
  await setDemoMode(request, 'up');
  await expect.poll(async () => (await incidents())[0]!.status, { timeout: 120_000 }).toBe('RESOLVED');

  // ---- outage 2: approve
  await setDemoMode(request, 'down');
  await expect.poll(async () => (await incidents()).length, { timeout: 90_000 }).toBe(2);
  const second = (await incidents())[1]!;
  await page.goto(`/incidents/${second.id}`);
  await expect(page.getByText('Pending approval')).toBeVisible({ timeout: 30_000 });
  expect((await incidents())[1]!.status).not.toBe('RESOLVED');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Recovery approved')).toBeVisible();

  // live on the open page (no reload): the execution succeeds and the incident resolves
  await expect(page.getByText('Succeeded', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('RESOLVED', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Verification check 2\/2 passed/)).toBeVisible();
  expect(await restarts()).toBe(restartsBefore + 1);

  const detail = await (await api.get(`/api/incidents/${second.id}`)).json();
  expect(detail.incident.status).toBe('RESOLVED');
  expect(detail.incident.recoveryOutcome).toBe('RECOVERED');
  // resolution happened only after the verification checks passed
  const exec = (await executions(second.id))[0]!;
  expect(exec.status).toBe('SUCCEEDED');
  const verified = exec.steps.filter((s) => s.action === 'VERIFY' && s.status === 'SUCCEEDED');
  expect(verified).toHaveLength(2);
  const lastVerification = Math.max(...verified.map((s) => Date.parse(s.createdAt)));
  expect(Date.parse(detail.incident.resolvedAt)).toBeGreaterThanOrEqual(lastVerification);
  const types = (detail.timeline as { type: string; message: string }[]).map((e) => e.type);
  expect(types.indexOf('RESOLVED')).toBeGreaterThan(types.lastIndexOf('CREATED'));

  await api.post(`/api/monitors/${monitorId}/pause`);
});
