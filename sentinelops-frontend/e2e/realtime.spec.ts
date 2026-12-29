import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';

/**
 * Live updates over STOMP in real browsers: two signed-in sessions of one organization and one of another
 * organization watch the monitors list; the monitored API goes down and comes back; only the authorized sessions
 * update, without reloading (polling is off while the socket is live).
 *
 * Optional: E2E_API_RESTART_CMD - a shell command that restarts the API process, to verify reconnect + replay.
 */
const TARGET = process.env.E2E_TARGET_URL ?? 'http://127.0.0.1:9090';
const DEMO_ADMIN = process.env.E2E_DEMO_ADMIN_URL ?? 'http://127.0.0.1:9090';
const ADMIN_TOKEN = process.env.DEMO_ADMIN_TOKEN ?? 'demo-admin-token';
const PASSWORD = 'E2ePassword123';

async function setDemoMode(request: APIRequestContext, mode: string) {
  const res = await request.post(`${DEMO_ADMIN}/admin/mode`, { data: { mode }, headers: { 'x-admin-token': ADMIN_TOKEN } });
  expect(res.ok()).toBeTruthy();
}

async function register(request: APIRequestContext, label: string) {
  const email = `rt-${label}-${Date.now()}@example.com`;
  const res = await request.post('/api/auth/register', { data: { email, password: PASSWORD, fullName: `RT ${label}`, organizationName: `RT ${label} ${Date.now()}` } });
  expect(res.status()).toBe(201);
  const body = await res.json();
  return { email, token: body.accessToken as string, orgId: body.defaultOrganizationId as string };
}

async function signedIn(browser: Browser, email: string): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.getByLabel('E-mail', { exact: true }).fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await page.goto('/monitors');
  await expect(page.getByTestId('realtime-indicator')).toHaveText('Live');
  return page;
}

test('monitor status changes reach every authorized browser session live', async ({ browser, request }) => {
  await setDemoMode(request, 'up');
  const owner = await register(request, 'owner');
  const outsider = await register(request, 'outsider');

  const a = await signedIn(browser, owner.email);
  const b = await signedIn(browser, owner.email);
  const other = await signedIn(browser, outsider.email);

  const created = await request.post('/api/monitors', {
    headers: { Authorization: `Bearer ${owner.token}`, 'X-Organization-Id': owner.orgId },
    data: { name: `Realtime ${Date.now()}`, url: `${TARGET}/health`, httpMethod: 'GET', checkIntervalSeconds: 10, timeoutMs: 3000, failureThreshold: 1, recoveryThreshold: 1, degradedThreshold: 3, maxResponseTimeMs: 2000, retryCount: 0, retryDelayMs: 0 },
  });
  expect(created.status()).toBe(201);
  const name = (await created.json()).name as string;

  // the new monitor appears in both owner sessions without a reload (MONITOR_STATUS_CHANGED)
  for (const p of [a, b]) await expect(p.getByTestId('monitor-row').filter({ hasText: name })).toBeVisible();
  for (const p of [a, b]) await expect(p.getByTestId('monitor-row').filter({ hasText: name }).getByTestId('status-badge')).toHaveText('UP', { timeout: 60_000 });

  await setDemoMode(request, 'down');
  for (const p of [a, b]) await expect(p.getByTestId('monitor-row').filter({ hasText: name }).getByTestId('status-badge')).toHaveText('DOWN', { timeout: 60_000 });
  // the incident list of an open session updates too
  await a.goto('/incidents');
  await expect(a.getByText(name).first()).toBeVisible();

  if (process.env.E2E_API_RESTART_CMD) {
    const { execSync } = await import('node:child_process');
    execSync(process.env.E2E_API_RESTART_CMD, { stdio: 'inherit' });
    await expect(b.getByTestId('realtime-indicator')).not.toHaveText('Live', { timeout: 15_000 });
    await expect(b.getByTestId('realtime-indicator')).toHaveText('Live', { timeout: 30_000 });
  }

  await setDemoMode(request, 'up');
  await expect(b.getByTestId('monitor-row').filter({ hasText: name }).getByTestId('status-badge')).toHaveText('UP', { timeout: 60_000 });

  // the other organization never saw any of it
  await expect(other.getByTestId('monitor-row')).toHaveCount(0);
  await expect(other.getByTestId('realtime-indicator')).toHaveText('Live');
});
