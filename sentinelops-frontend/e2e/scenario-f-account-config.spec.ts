import { expect, test } from '@playwright/test';
import { as, PASSWORD, registerAccount, setDemoMode, signIn, STACK, stack, TARGET } from './support';

/**
 * Scenario F - account, team and configuration flows through the UI: monitor create/edit/duplicate/delete with
 * confirmation, a maintenance window that really suppresses incidents, team invitation accepted by an existing
 * account, profile update and password change.
 */
test('configuration and account flows work end to end', async ({ browser, request }) => {
  if (STACK) stack('pause-all');
  await setDemoMode(request, 'up');
  const owner = await registerAccount(request, 'owner');
  const api = as(request, owner);
  const page = await signIn(browser, owner.email, '/monitors/new');
  const name = `Configured API ${Date.now()}`;

  // ---- monitor: create through the form (with validation), edit, duplicate, delete
  await page.getByRole('button', { name: /create monitor/i }).click();
  await expect(page.getByText(/required/i).first()).toBeVisible(); // client-side validation before any request
  await page.getByLabel('Monitor name').fill(name);
  await page.getByLabel('URL').fill(`${TARGET}/health`);
  await page.getByLabel('Check interval (seconds)').fill('10');
  await page.getByLabel('Timeout (ms)').fill('3000');
  await page.getByLabel('Failures before DOWN').fill('1');
  await page.getByLabel('Successes before recovered').fill('1');
  await page.getByRole('button', { name: /create monitor/i }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByTestId('status-badge').first()).toHaveText('UP', { timeout: 60_000 });
  const monitorId = page.url().split('/monitors/')[1]!.split(/[/?#]/)[0]!;

  await page.goto(`/monitors/${monitorId}/edit`);
  await page.getByLabel('Check interval (seconds)').fill('30');
  await page.getByRole('button', { name: /save/i }).click();
  await expect.poll(async () => (await (await api.get(`/api/monitors/${monitorId}`)).json()).checkIntervalSeconds).toBe(30);

  await page.goto('/monitors');
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByText('Monitor duplicated (paused)')).toBeVisible();
  await expect(page).toHaveURL(/\/monitors\/[0-9a-f-]+\/edit$/); // opens the copy for editing
  await expect(page.getByLabel('Monitor name')).toHaveValue(`${name} (copy)`);
  await page.goto('/monitors');
  const copy = page.getByTestId('monitor-row').filter({ hasText: `${name} (copy)` });
  await expect(copy).toBeVisible();
  await copy.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText(`Delete ${name} (copy)?`);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(copy).toBeVisible(); // cancelling deletes nothing
  await copy.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete monitor' }).click();
  await expect(page.getByText('Monitor deleted')).toBeVisible();
  await expect(copy).toHaveCount(0);

  // ---- maintenance window: active now, scoped to the monitor -> an outage opens no incident
  await page.goto('/maintenance');
  await page.getByRole('button', { name: 'Schedule maintenance' }).first().click();
  const d = page.getByRole('dialog');
  await d.getByLabel('Title').fill('Planned DB upgrade');
  await d.getByLabel('Scope').selectOption({ label: name });
  const local = (ms: number) => {
    const t = new Date(Date.now() + ms);
    return new Date(t.getTime() - t.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  };
  await d.getByLabel('Starts').fill(local(-60_000));
  await d.getByLabel('Ends').fill(local(30 * 60_000));
  await d.getByRole('button', { name: 'Schedule' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Planned DB upgrade' }).getByText('Active')).toBeVisible();
  await api.put(`/api/monitors/${monitorId}`, { ...(await (await api.get(`/api/monitors/${monitorId}`)).json()), checkIntervalSeconds: 10, headers: [] });
  await setDemoMode(request, 'down');
  await expect.poll(async () => (await (await api.get(`/api/monitors/${monitorId}`)).json()).status, { timeout: 60_000 }).toBe('DOWN');
  await page.waitForTimeout(5000);
  expect((await (await api.get(`/api/incidents?monitorId=${monitorId}&state=all`)).json()).totalElements).toBe(0);
  await setDemoMode(request, 'up');
  await page.getByRole('button', { name: 'Delete Planned DB upgrade' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('No maintenance windows')).toBeVisible();
  await api.post(`/api/monitors/${monitorId}/pause`);

  // ---- team: invite an address without an account, who signs up separately and then accepts the invitation
  const inviteeEmail = `invitee-${Date.now()}@example.com`;
  await page.goto('/team');
  await page.getByLabel('Email').fill(inviteeEmail);
  await page.getByLabel('Role').selectOption('MEMBER');
  await page.getByRole('button', { name: 'Invite' }).click();
  await expect(page.getByText(`Invitation sent to ${inviteeEmail}`)).toBeVisible();
  const link = await page.locator('code').filter({ hasText: '/register?invite=' }).innerText();
  const token = new URL(link).searchParams.get('invite')!;
  await expect(page.getByText('Pending invitations')).toBeVisible();

  const reg = await request.post('/api/auth/register', { data: { email: inviteeEmail, password: PASSWORD, fullName: 'Invited Person', organizationName: `Own org ${Date.now()}` } });
  expect(reg.status()).toBe(201);
  const ctx = await browser.newContext();
  const invitee = await ctx.newPage();
  await invitee.goto(`/register?invite=${token}`);
  await invitee.getByRole('link', { name: 'Sign in to accept the invitation' }).click();
  await invitee.getByLabel('E-mail', { exact: true }).fill(inviteeEmail);
  await invitee.getByLabel('Password').fill(PASSWORD);
  await invitee.getByRole('button', { name: 'Sign in' }).click();
  await expect(invitee.getByRole('heading', { name: 'Join organization' })).toBeVisible(); // returned to the invitation
  await invitee.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(invitee.getByText('Invitation accepted')).toBeVisible();
  await expect(invitee.getByTestId('org-switcher')).toContainText(/owner org/);
  await page.reload();
  await expect(page.getByRole('row').filter({ hasText: inviteeEmail }).getByRole('combobox')).toHaveValue('MEMBER');
  await expect(page.getByText('Pending invitations')).toHaveCount(0);

  // ---- profile and password
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Preferences' }).click();
  await expect(page.getByTestId('timezone-note')).toContainText(/\w+\/\w+|UTC/);
  await page.getByRole('tab', { name: 'Profile' }).click();
  await page.getByLabel('Full name').fill('Renamed Owner');
  await page.getByRole('button', { name: 'Save profile' }).click();
  await expect.poll(async () => (await (await api.get('/api/auth/me')).json()).fullName).toBe('Renamed Owner');
  await page.getByRole('tab', { name: 'Security' }).click();
  await page.getByLabel('Current password').fill(PASSWORD);
  await page.getByLabel('New password').fill('Changed-Password-2026');
  await page.getByRole('button', { name: 'Update password' }).click();
  await expect(page.getByText(/password (updated|changed)/i)).toBeVisible();
  expect((await request.post('/api/auth/login', { data: { email: owner.email, password: PASSWORD } })).status()).toBe(401);
  expect((await request.post('/api/auth/login', { data: { email: owner.email, password: 'Changed-Password-2026' } })).status()).toBe(200);
});
