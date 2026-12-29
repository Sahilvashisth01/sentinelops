import { expect, test } from '@playwright/test';
import { as, monitorRequest, registerAccount, setDemoMode, signIn, sinkMessages, SMTP_SINK, stack, STACK, TARGET } from './support';

/**
 * Scenario B - alert management through the UI and the real dispatcher:
 * email (delivered to the SMTP sink), Slack (a hooks.slack.com URL this environment cannot reach: real failure and
 * retries) and a signed webhook (demo API). Severity rules, delivery history, failure details, retries and the
 * cooldown window are verified against what the backend actually recorded.
 */
test('alerts are dispatched per rules, failures retried and repeats suppressed by cooldown', async ({ browser, request }) => {
  test.skip(!SMTP_SINK, 'needs E2E_SMTP_SINK_URL (infra/dev/smtp-sink.mjs)');
  if (STACK) stack('pause-all'); // monitors left by earlier runs would react to the shared demo API
  await setDemoMode(request, 'up');
  const owner = await registerAccount(request, 'alerts');
  const api = as(request, owner);
  const name = `Alerted API ${Date.now()}`;
  const recipient = `oncall-${Date.now()}@example.com`;

  const page = await signIn(browser, owner.email, '/alerts');
  const addChannel = async (fill: (d: ReturnType<typeof page.getByRole>) => Promise<void>) => {
    await page.getByRole('button', { name: 'Add channel' }).first().click();
    const d = page.getByRole('dialog');
    await fill(d);
    await d.getByRole('button', { name: 'Create channel' }).click();
    await expect(d).toBeHidden();
  };
  await addChannel(async (d) => {
    await d.getByLabel('Name').fill('On-call email');
    await d.getByLabel('Recipients').fill(recipient);
    await d.getByLabel('Cooldown (seconds)').fill('0');
  });
  await addChannel(async (d) => {
    await d.getByLabel('Name').fill('Team Slack');
    await d.getByLabel('Type').selectOption('SLACK');
    await d.getByLabel('Slack webhook URL').fill('https://hooks.slack.com/services/T000/B000/e2e-unreachable');
    await d.getByLabel('Cooldown (seconds)').fill('0');
  });
  await addChannel(async (d) => {
    await d.getByLabel('Name').fill('Ops webhook');
    await d.getByLabel('Type').selectOption('WEBHOOK');
    await d.getByLabel('Webhook URL').fill(`${TARGET}/hooks/alerts`);
    await d.getByLabel('Signing secret (optional)').fill('e2e-signing-secret');
    await d.getByLabel('Cooldown (seconds)').fill('600');
  });
  await addChannel(async (d) => {
    await d.getByLabel('Name').fill('Critical only');
    await d.getByLabel('Type').selectOption('WEBHOOK');
    await d.getByLabel('Webhook URL').fill(`${TARGET}/hooks/alerts`);
    await d.getByLabel('Minimum severity').selectOption('CRITICAL');
  });
  await expect(page.getByRole('button', { name: 'Edit Critical only' })).toBeVisible();

  // Test buttons hit the real senders.
  await page.getByRole('button', { name: 'Send test notification to On-call email' }).click();
  await expect(page.getByText('Test notification delivered')).toBeVisible();
  await page.getByRole('button', { name: 'Send test notification to Team Slack' }).click();
  await expect(page.getByText(/Delivery failed/)).toBeVisible();
  await expect.poll(async () => (await sinkMessages(request)).some((m) => m.to.join(',').includes(recipient) && /Test notification/.test(m.subject))).toBe(true);

  // An outage of a monitor opens a MAJOR incident.
  const created = await api.post('/api/monitors', monitorRequest(name, { failureThreshold: 2, recoveryThreshold: 1 }));
  expect(created.status()).toBe(201);
  const monitorId = (await created.json()).id as string;
  await expect.poll(async () => (await (await api.get(`/api/monitors/${monitorId}`)).json()).status, { timeout: 60_000 }).toBe('UP');
  await setDemoMode(request, 'down');
  await expect.poll(async () => (await (await api.get(`/api/incidents?monitorId=${monitorId}`)).json()).totalElements, { timeout: 90_000 }).toBe(1);

  // Delivery history: email + webhook delivered, Slack failed (and retried), CRITICAL-only channel not addressed.
  const deliveries = async () => ((await (await api.get('/api/notifications/deliveries?size=100')).json()).content as { channelName: string; eventType: string; status: string; attempts: number; lastError: string | null }[]).filter((d) => d.eventType === 'INCIDENT_OPENED');
  await expect.poll(async () => (await deliveries()).map((d) => `${d.channelName}:${d.status}`).sort(), { timeout: 60_000 }).toEqual(['On-call email:SENT', 'Ops webhook:SENT', 'Team Slack:FAILED']);
  // The failed Slack delivery is never dropped: it is retried with backoff, or deferred while the channel's
  // circuit breaker is open (5 consecutive failures, including the test message, open it for 30 s).
  await expect
    .poll(async () => {
      const d = (await deliveries()).find((x) => x.channelName === 'Team Slack')!;
      return d.attempts >= 2 || /Circuit open/.test(d.lastError ?? '');
    }, { timeout: 90_000 })
    .toBe(true);
  await expect.poll(async () => (await sinkMessages(request)).some((m) => m.to.join(',').includes(recipient) && m.subject.includes(name))).toBe(true);

  // The UI shows the same history (live, no reload) with failure details.
  const slackRow = page.getByRole('row').filter({ hasText: 'Team Slack' }).filter({ hasText: 'Incident opened' });
  await expect(slackRow.getByText('FAILED')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('row').filter({ hasText: 'Ops webhook' }).filter({ hasText: 'Incident opened' }).getByText('SENT')).toBeVisible();
  await slackRow.getByTitle('Show delivery details').click();
  const details = page.getByRole('dialog');
  await expect(details.getByText('Delivery details')).toBeVisible();
  await expect(details.getByText(/of \d+/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await page.getByLabel('Delivery channel filter').selectOption({ label: 'Ops webhook' });
  await expect(page.getByRole('row').filter({ hasText: 'Team Slack' })).toHaveCount(0);
  await page.getByLabel('Delivery channel filter').selectOption({ label: 'All channels' });

  // Recover, then fail again within the webhook's 600 s cooldown: that alert is recorded as suppressed.
  await setDemoMode(request, 'up');
  await expect.poll(async () => (await (await api.get(`/api/incidents?monitorId=${monitorId}&state=active`)).json()).totalElements, { timeout: 60_000 }).toBe(0);
  await setDemoMode(request, 'down');
  await expect.poll(async () => (await (await api.get(`/api/incidents?monitorId=${monitorId}`)).json()).totalElements, { timeout: 90_000 }).toBe(2);
  await expect
    .poll(async () => (await deliveries()).filter((d) => d.channelName === 'Ops webhook').map((d) => d.status).sort(), { timeout: 30_000 })
    .toEqual(['SENT', 'SUPPRESSED']);
  const suppressed = (await deliveries()).find((d) => d.channelName === 'Ops webhook' && d.status === 'SUPPRESSED')!;
  expect(suppressed.lastError).toMatch(/cooldown/i);
  await expect.poll(async () => (await deliveries()).filter((d) => d.channelName === 'On-call email').map((d) => d.status), { timeout: 30_000 }).toEqual(['SENT', 'SENT']); // cooldown 0
  expect((await deliveries()).some((d) => d.channelName === 'Critical only')).toBe(false);

  await setDemoMode(request, 'up');
  await api.post(`/api/monitors/${monitorId}/pause`);
});
