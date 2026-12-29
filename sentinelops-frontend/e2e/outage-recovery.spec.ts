import { expect, test, type Page } from '@playwright/test';

/**
 * Full acceptance workflow, driven through the real UI and the real backend:
 * register → organization → recovery policy → monitor → checks run → target goes down →
 * incident opens automatically → recovery webhook restarts the target → verification →
 * incident resolves → analytics and history reflect it.
 *
 * Requires the demo API (infra/demo-api) to be reachable by the backend at E2E_TARGET_URL and
 * by this test at E2E_DEMO_ADMIN_URL, and SSRF_ALLOWED_HOSTS to include its host.
 */
const TARGET = process.env.E2E_TARGET_URL ?? 'http://127.0.0.1:9090';
const DEMO_ADMIN = process.env.E2E_DEMO_ADMIN_URL ?? 'http://127.0.0.1:9090';
const ADMIN_TOKEN = process.env.DEMO_ADMIN_TOKEN ?? 'demo-admin-token';
const SHOTS = process.env.E2E_SCREENSHOTS;

async function setDemoMode(page: Page, mode: string) {
  const res = await page.request.post(`${DEMO_ADMIN}/admin/mode`, { data: { mode }, headers: { 'x-admin-token': ADMIN_TOKEN } });
  expect(res.ok()).toBeTruthy();
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

test('API outage is detected, recovered automatically and resolved', async ({ page }) => {
  const stamp = Date.now();
  const email = `e2e-${stamp}@example.com`;
  await setDemoMode(page, 'up');

  // 1-3. Register (creates the organization) and land on the dashboard signed in.
  await page.goto('/register');
  await page.getByLabel('Full name').fill('E2E Operator');
  await page.getByLabel('Work e-mail').fill(email);
  await page.getByLabel('Password').fill('E2ePassword123');
  await page.getByLabel('Organization name').fill(`E2E Org ${stamp}`);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();

  // Safe recovery policy: verify + call the approved restart webhook.
  await page.getByRole('link', { name: 'Recovery Workflows' }).click();
  await page.getByRole('button', { name: 'New policy' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Restart demo service');
  await dialog.getByLabel('Call recovery webhook').check();
  await dialog.getByLabel('Webhook URL').fill(`${TARGET}/hooks/restart`);
  await dialog.getByLabel('Initial delay (s)').fill('1');
  await dialog.getByLabel('Backoff base (s)').fill('2');
  await dialog.getByLabel('Verification delay (s)').fill('2');
  await dialog.getByLabel('Cooldown (s)').fill('0');
  await dialog.getByRole('button', { name: 'Create policy' }).click();
  await expect(page.getByText('Restart demo service')).toBeVisible();

  // 4. Register an API monitor.
  await page.getByRole('link', { name: 'Monitors' }).click();
  await page.getByRole('link', { name: /new monitor|create monitor/i }).first().click();
  await page.getByLabel('Monitor name').fill('E2E Demo API');
  await page.getByLabel('URL').fill(`${TARGET}/health`);
  await page.getByLabel('Check interval (seconds)').fill('10');
  await page.getByLabel('Timeout (ms)').fill('5000');
  await page.getByLabel('Failures before DOWN').fill('3');
  await page.getByLabel('Successes before recovered').fill('2');
  await page.getByLabel('Recovery policy').selectOption({ label: 'Restart demo service' });
  await page.getByRole('button', { name: 'Test configuration' }).click();
  await expect(page.getByTestId('test-result')).toContainText('SUCCESS');
  await page.getByRole('button', { name: /create monitor/i }).click();

  // 5-7. Scheduled checks run and record real status codes and latency.
  await expect(page.getByRole('heading', { name: 'E2E Demo API' })).toBeVisible();
  await expect(page.getByTestId('status-badge').first()).toHaveText(/UP/, { timeout: 60_000 });
  await page.getByRole('tab', { name: 'Check log' }).click();
  await expect(page.getByRole('cell', { name: '200' }).first()).toBeVisible({ timeout: 30_000 });
  await shot(page, '01-monitor-up');

  // 8-10. The target goes down; consecutive failures open exactly one incident.
  await setDemoMode(page, 'down');
  await page.getByRole('link', { name: 'Incidents' }).click();
  const incidentLink = page.getByRole('link', { name: 'E2E Demo API is down' });
  await expect(incidentLink).toBeVisible({ timeout: 90_000 }); // 3 failed checks at 10 s + scheduling slack
  await expect(page.getByRole('link', { name: 'E2E Demo API is down' })).toHaveCount(1);
  await shot(page, '02-incident-open');

  // 11-16. Recovery webhook restarts the service, verification passes, incident resolves (live updates).
  await incidentLink.click();
  await expect(page.getByText('Automated recovery')).toBeVisible();
  await expect(page.getByText('RESOLVED', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Webhook accepted/)).toBeVisible();
  await expect(page.getByText(/Succeeded/).first()).toBeVisible();
  await shot(page, '03-incident-resolved');

  // An alert/in-app notification was produced.
  await page.getByRole('button', { name: /notifications/i }).click();
  await expect(page.getByText(/E2E Demo API/).first()).toBeVisible();
  await page.keyboard.press('Escape');

  // 17. Analytics reflect the downtime and incident.
  await page.getByRole('link', { name: 'Analytics' }).click();
  await page.getByRole('button', { name: '1h' }).click();
  await expect(page.getByText('MTTR')).toBeVisible();
  const perfRow = page.getByRole('row', { name: /E2E Demo API/ });
  await expect(perfRow).toContainText('1'); // one incident
  await shot(page, '04-analytics');

  // 18. History stays accessible.
  await page.getByRole('link', { name: 'Incidents' }).click();
  await page.getByRole('button', { name: 'Resolved' }).click();
  await expect(page.getByRole('link', { name: 'E2E Demo API is down' })).toBeVisible();

  // Leave the shared demo API to the next scenario: pause this monitor (its recovery webhook would restart the demo).
  await page.getByRole('link', { name: 'Monitors' }).click();
  await page.getByRole('button', { name: 'Actions for E2E Demo API' }).first().click();
  await page.getByRole('menuitem', { name: 'Pause' }).click();
  await expect(page.getByText('Monitor paused')).toBeVisible();
});
