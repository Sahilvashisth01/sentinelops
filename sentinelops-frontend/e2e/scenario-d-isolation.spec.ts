import { expect, test, type Page } from '@playwright/test';
import { as, monitorRequest, registerAccount, signIn, TARGET } from './support';

/** Opens a raw STOMP session from the browser page and reports how the server answered a SUBSCRIBE. */
async function stompSubscribe(page: Page, token: string, destination: string): Promise<{ connected: boolean; error: string | null }> {
  return page.evaluate(
    ({ token, destination }) =>
      new Promise((resolve) => {
        const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`, ['v12.stomp']);
        let connected = false;
        const done = (error: string | null) => {
          ws.close();
          resolve({ connected, error });
        };
        ws.onopen = () => ws.send(`CONNECT\naccept-version:1.2\nheart-beat:0,0\nAuthorization:Bearer ${token}\n\n\0`);
        ws.onmessage = (m) => {
          const frame = String(m.data);
          if (frame.startsWith('CONNECTED')) {
            connected = true;
            ws.send(`SUBSCRIBE\nid:0\ndestination:${destination}\nreceipt:r0\n\n\0`);
          } else if (frame.startsWith('RECEIPT')) done(null);
          else if (frame.startsWith('ERROR')) done(/message:([^\n]*)/.exec(frame)?.[1] ?? 'error');
        };
        ws.onerror = () => done('socket error');
        setTimeout(() => done('timeout'), 8000);
      }),
    { token, destination },
  );
}

/**
 * Scenario D - two organizations. Nothing of one is visible to the other: REST (reads, writes, organization header
 * spoofing), WebSocket subscriptions, and the UI (lists, direct links, organization switcher).
 */
test('organizations are completely isolated over REST, WebSocket and the UI', async ({ browser, request }) => {
  const alpha = await registerAccount(request, 'alpha', `Alpha ${Date.now()}`);
  const beta = await registerAccount(request, 'beta', `Beta ${Date.now()}`);
  const a = as(request, alpha);

  // Alpha's resources
  const created = async (res: Promise<import('@playwright/test').APIResponse>) => {
    const r = await res;
    expect(r.status(), await r.text()).toBe(201);
    return r.json();
  };
  const monitor = await created(a.post('/api/monitors', monitorRequest(`Alpha private API ${Date.now()}`)));
  await a.post(`/api/monitors/${monitor.id}/pause`);
  const channel = await created(a.post('/api/notifications/channels', { name: 'alpha-hook', type: 'WEBHOOK', config: { webhookUrl: `${TARGET}/hooks/alerts` } }));
  const policy = await created(
    a.post('/api/recovery/policies', {
      name: 'alpha-policy', actions: ['RETRY_HEALTH_CHECK'], initialDelaySeconds: 0, maxAttempts: 1, backoffBaseSeconds: 1, backoffMultiplier: 2,
      maxBackoffSeconds: 5, cooldownSeconds: 0, actionTimeoutSeconds: 5, verificationChecks: 1, verificationDelaySeconds: 0, requiresApproval: true, minSeverity: 'WARNING',
    }),
  );
  const page = await created(a.post('/api/status-pages', { title: 'Alpha status', slug: `alpha-${Date.now()}`, published: true, components: [{ monitorId: monitor.id, displayName: 'Public API' }] }));

  // ---- REST: Beta in its own organization cannot see or touch Alpha's resources (404, not 403: no existence leak)
  const b = as(request, beta);
  for (const url of [`/api/monitors/${monitor.id}`, `/api/monitors/${monitor.id}/checks`, `/api/recovery/policies/${policy.id}`, `/api/status-pages/${page.id}`]) {
    expect((await b.get(url)).status(), url).toBe(404);
  }
  expect((await b.put(`/api/monitors/${monitor.id}`, monitorRequest('hijack'))).status()).toBe(404);
  expect((await b.delete(`/api/monitors/${monitor.id}`)).status()).toBe(404);
  expect((await b.post(`/api/monitors/${monitor.id}/pause`)).status()).toBe(404);
  expect((await b.post(`/api/notifications/channels/${channel.id}/test`)).status()).toBe(404);
  expect((await b.delete(`/api/notifications/channels/${channel.id}`)).status()).toBe(404);
  expect((await (await b.get('/api/monitors')).json()).totalElements).toBe(0);
  expect(await (await b.get('/api/notifications/channels')).json()).toEqual([]);
  expect(await (await b.get('/api/recovery/policies')).json()).toEqual([]);
  // ...and cannot switch into Alpha's organization by sending its id
  const spoof = as(request, beta, alpha.orgId);
  expect([403, 404]).toContain((await spoof.get('/api/monitors')).status());
  expect([403, 404]).toContain((await spoof.get(`/api/monitors/${monitor.id}`)).status());
  expect([403, 404]).toContain((await spoof.get(`/api/organizations/${alpha.orgId}/members`)).status());
  // Alpha still sees everything
  expect((await a.get(`/api/monitors/${monitor.id}`)).status()).toBe(200);

  // ---- UI as Beta
  const ui = await signIn(browser, beta.email, '/monitors');
  await expect(ui.getByText(monitor.name)).toHaveCount(0);
  await ui.goto(`/monitors/${monitor.id}`);
  await expect(ui.getByRole('alert')).toContainText('Not found');
  await expect(ui.getByText(monitor.name)).toHaveCount(0);
  await ui.goto('/alerts');
  await expect(ui.getByText('No alert channels')).toBeVisible();
  await ui.goto('/recovery');
  await expect(ui.getByText('alpha-policy')).toHaveCount(0);
  await ui.getByRole('button', { name: 'User menu' }).click();
  await expect(ui.getByText(/Alpha \d+/)).toHaveCount(0);
  await ui.keyboard.press('Escape');

  // ---- WebSocket: Beta may subscribe to its own organization only
  expect(await stompSubscribe(ui, beta.token, `/topic/org.${beta.orgId}`)).toEqual({ connected: true, error: null });
  expect(await stompSubscribe(ui, beta.token, `/topic/org.${alpha.orgId}`)).toEqual({ connected: true, error: 'Not a member of this organization' });
  expect(await stompSubscribe(ui, beta.token, `/topic/org.${alpha.orgId}.incidents`)).toEqual({ connected: true, error: 'Not a member of this organization' });
  expect(await stompSubscribe(ui, 'forged.token.value', `/topic/org.${beta.orgId}`)).toEqual({ connected: false, error: 'Invalid token' });

  // ---- public status page exposes only the safe projection
  const pub = await (await request.get(`/api/public/status/${page.slug}`)).json();
  expect(JSON.stringify(pub)).not.toContain(TARGET);
  expect(JSON.stringify(pub)).not.toContain(alpha.orgId);
});
