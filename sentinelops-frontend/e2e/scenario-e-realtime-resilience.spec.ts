import { expect, test, type Page } from '@playwright/test';
import { API_DIRECT, as, monitorRequest, registerAccount, setDemoMode, signIn, stack, STACK } from './support';

const badge = (p: Page, name: string) => p.getByTestId('monitor-row').filter({ hasText: name }).getByTestId('status-badge');
const indicator = (p: Page) => p.getByTestId('realtime-indicator');

/**
 * Scenario E - live updates across process failures, with two browser sessions of one organization that are never
 * reloaded: worker restart, API restart, and a Redis outage (the real-time transport) with reconciliation.
 * Requires E2E_STACK_CMD (infra/dev/e2e-stack.sh) to restart processes and stop Redis.
 */
test('live dashboards survive worker and API restarts and a Redis outage, then reconcile', async ({ browser, request }) => {
  test.skip(!STACK, 'needs E2E_STACK_CMD to restart processes');
  test.setTimeout(8 * 60_000);
  stack('pause-all');
  await setDemoMode(request, 'up');
  const owner = await registerAccount(request, 'realtime');
  const api = as(request, owner);
  const name = `Resilient API ${Date.now()}`;
  const created = await api.post('/api/monitors', monitorRequest(name, { failureThreshold: 1, recoveryThreshold: 1 }));
  expect(created.status()).toBe(201);
  const id = (await created.json()).id as string;

  const one = await signIn(browser, owner.email, '/monitors');
  const two = await signIn(browser, owner.email, '/monitors');
  for (const p of [one, two]) {
    await expect(indicator(p)).toHaveText('Live');
    await expect(badge(p, name)).toHaveText('UP', { timeout: 60_000 });
  }

  // 1) worker restart while the service fails: checks resume on the new worker and both sessions turn DOWN live
  await setDemoMode(request, 'down');
  stack('restart-worker', { DOWN_SECONDS: '3' });
  for (const p of [one, two]) await expect(badge(p, name)).toHaveText('DOWN', { timeout: 60_000 });

  // 2) API restart: sessions drop to Reconnecting/Polling, come back Live, and replay what they missed
  stack('restart-api', { DOWN_SECONDS: '4' });
  for (const p of [one, two]) await expect(indicator(p)).not.toHaveText('Live', { timeout: 20_000 });
  await setDemoMode(request, 'up'); // recovers while the API may still be reconnecting clients
  for (const p of [one, two]) {
    await expect(indicator(p)).toHaveText('Live', { timeout: 30_000 });
    await expect(badge(p, name)).toHaveText('UP', { timeout: 60_000 });
  }

  // 3) Redis outage: sockets stay open, REST keeps working, changes made meanwhile are reconciled after Redis returns
  stack('redis-stop');
  try {
    await one.waitForTimeout(1500);
    await expect(indicator(two)).toHaveText('Live');
    await one.getByRole('button', { name: `Actions for ${name}` }).click();
    await one.getByRole('menuitem', { name: 'Pause' }).click();
    await expect(one.getByText('Monitor paused')).toBeVisible();
    await expect(badge(one, name)).toHaveText('PAUSED'); // the acting session re-reads over REST
    expect((await (await api.get(`/api/monitors/${id}`)).json()).status).toBe('PAUSED'); // PostgreSQL is the source of truth
    await two.waitForTimeout(2000);
    await expect(badge(two, name)).toHaveText('UP'); // the event could not be delivered while Redis was down
  } finally {
    stack('redis-start');
  }
  // Redis is back: the API's subscription is restored and every client is told to resynchronize
  await expect(badge(two, name)).toHaveText('PAUSED', { timeout: 30_000 });
  await expect(indicator(two)).toHaveText('Live');

  // live delivery works again afterwards
  await api.post(`/api/monitors/${id}/resume`);
  for (const p of [one, two]) await expect(badge(p, name)).not.toHaveText('PAUSED', { timeout: 30_000 });
  await api.post(`/api/monitors/${id}/pause`);
});

/** PostgreSQL (the source of truth) unavailable: pages show a clear error with Retry, then recover without a reload. */
test('a PostgreSQL outage shows retryable errors and the dashboard recovers afterwards', async ({ browser, request }) => {
  test.skip(!STACK, 'needs E2E_STACK_CMD to stop PostgreSQL');
  const owner = await registerAccount(request, 'pgdown');
  const page = await signIn(browser, owner.email, '/monitors');
  await expect(page.getByRole('heading', { name: 'Monitors' })).toBeVisible();
  stack('pg-stop');
  try {
    await page.getByRole('link', { name: 'Incidents' }).click();
    const error = page.getByRole('alert').filter({ hasText: 'Could not load data' });
    await expect(error).toBeVisible({ timeout: 30_000 });
    await expect(error.getByRole('button', { name: 'Retry' })).toBeVisible();
    const health = await request.get(`${API_DIRECT}/actuator/health`);
    expect(health.status()).toBe(503);
  } finally {
    stack('pg-start');
  }
  await expect.poll(async () => (await request.get(`${API_DIRECT}/actuator/health`)).status(), { timeout: 30_000 }).toBe(200);
  await page.getByRole('alert').getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('heading', { name: 'Incidents', exact: true })).toBeVisible();
});
