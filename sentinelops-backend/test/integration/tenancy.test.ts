import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';

/** Port of the Java TenantIsolationIT: cross-tenant access, RBAC and secret exposure through the HTTP API. */
describe('tenant isolation, RBAC and secret handling', () => {
  let t: TestApp;
  beforeAll(() => {
    t = createTestApp();
  });
  afterAll(() => t.close());

  const as = (s: Session, orgId = s.orgId) => api(t.app, { token: s.token, orgId });

  async function createSecretMonitor(s: Session) {
    const res = await as(s).post(
      '/api/monitors',
      monitorBody({
        name: 'Payments API',
        url: 'https://api.example.com/tenant',
        checkIntervalSeconds: 3600,
        authType: 'BEARER',
        auth: { token: 'tok-SUPER-SECRET-123' },
        headers: [{ name: 'X-Api-Secret', value: 'hdr-SECRET-456' }],
      }),
    );
    expect(res.status).toBe(201);
    return res.body;
  }

  it('another organization cannot see or modify resources', async () => {
    const alice = await registerUser(t.app);
    const bob = await registerUser(t.app);
    const { id } = await createSecretMonitor(alice);
    const b = as(bob);
    expect((await b.get(`/api/monitors/${id}`)).status).toBe(404);
    expect((await b.put(`/api/monitors/${id}`, monitorBody({ name: 'hijack' }))).status).toBe(404);
    expect((await b.delete(`/api/monitors/${id}`)).status).toBe(404);
    expect((await b.post(`/api/monitors/${id}/pause`)).status).toBe(404);
    expect((await b.post(`/api/monitors/${id}/duplicate`)).status).toBe(404);
    expect((await b.get(`/api/monitors/${id}/checks`)).status).toBe(404);
    expect((await b.get(`/api/analytics/uptime?monitorId=${id}`)).status).toBe(404);
    // As in Java, the per-monitor incident list is tenant-filtered (empty page) rather than 404.
    expect((await b.get(`/api/incidents/by-monitor/${id}`)).body.content).toEqual([]);
    expect((await b.post('/api/monitors/bulk/pause', { ids: [id] })).body).toEqual({ updated: 0 });
    expect((await b.get('/api/monitors')).body.content).toEqual([]);
    expect((await b.get('/api/incidents')).body.content).toEqual([]);
    expect(JSON.stringify((await b.get('/api/audit-logs')).body)).not.toContain(id);

    // Claiming membership of Alice's organization through the header is rejected.
    const forged = await as(bob, alice.orgId).get('/api/monitors');
    expect(forged.status).toBe(403);
    // Non-members get 404 so the organization's existence is not revealed.
    expect((await b.get(`/api/organizations/${alice.orgId}/members`)).status).toBe(404);
    expect((await b.get(`/api/organizations/${alice.orgId}`)).status).toBe(404);

    const mine = await as(alice).get(`/api/monitors/${id}`);
    expect(mine.status).toBe(200);
    expect(mine.body.name).toBe('Payments API');
  });

  it('encrypts secrets at rest and never returns them', async () => {
    const alice = await registerUser(t.app);
    const created = await createSecretMonitor(alice);
    const detail = (await as(alice).get(`/api/monitors/${created.id}`)).body;
    const list = (await as(alice).get('/api/monitors')).body;
    for (const out of [created, detail, list].map((x) => JSON.stringify(x))) {
      expect(out).not.toContain('tok-SUPER-SECRET-123');
      expect(out).not.toContain('hdr-SECRET-456');
    }
    expect(JSON.stringify(detail)).toContain('X-Api-Secret');

    const row = async () =>
      (await t.ctx.prisma.$queryRawUnsafe<{ h: string | null; a: string | null }[]>(
        'SELECT request_headers_enc h, auth_config_enc a FROM monitors WHERE id = $1::uuid',
        created.id,
      ))[0]!;
    const before = await row();
    expect(before.h).not.toContain('hdr-SECRET-456');
    expect(before.a).not.toContain('tok-SUPER-SECRET-123');

    // Updating without re-sending secrets keeps them (write-only semantics).
    const upd = await as(alice).put(
      `/api/monitors/${created.id}`,
      monitorBody({ name: 'Payments API v2', url: 'https://api.example.com/tenant', checkIntervalSeconds: 3600, authType: 'BEARER', headers: [{ name: 'X-Api-Secret' }], version: created.version }),
    );
    expect(upd.status).toBe(200);
    const after = await row();
    expect(t.ctx.crypto.decrypt(after.a)).toBe(t.ctx.crypto.decrypt(before.a));
    expect(t.ctx.crypto.decrypt(after.h)).toContain('hdr-SECRET-456');

    // Notification channel secrets are masked too.
    const channel = await as(alice).post('/api/notifications/channels', {
      name: 'Ops hook',
      type: 'WEBHOOK',
      config: { webhookUrl: 'https://hooks.example.com/hook?key=chan-SECRET-789', secret: 'sign-SECRET' },
    });
    expect(channel.status).toBe(201);
    const channels = await as(alice).get('/api/notifications/channels');
    const out = JSON.stringify(channel.body) + JSON.stringify(channels.body);
    expect(out).not.toContain('chan-SECRET-789');
    expect(out).not.toContain('sign-SECRET');
  });

  it('enforces roles on the server', async () => {
    const admin = await registerUser(t.app);
    const viewer = await registerUser(t.app);
    const member = await registerUser(t.app);
    const a = as(admin);
    expect((await a.post(`/api/organizations/${admin.orgId}/members`, { email: viewer.email, role: 'VIEWER' })).status).toBe(201);
    expect((await a.post(`/api/organizations/${admin.orgId}/members`, { email: member.email, role: 'MEMBER' })).status).toBe(201);
    const asViewer = as(viewer, admin.orgId);
    const asMember = as(member, admin.orgId);
    const { id } = await createSecretMonitor(admin);

    expect((await asViewer.get(`/api/monitors/${id}`)).status).toBe(200);
    expect((await asViewer.post('/api/monitors', monitorBody())).status).toBe(403);
    expect((await asViewer.post(`/api/monitors/${id}/pause`)).status).toBe(403);
    expect((await asViewer.delete(`/api/monitors/${id}`)).status).toBe(403);
    expect((await asMember.post(`/api/monitors/${id}/pause`)).status).toBe(200);
    expect((await asMember.delete(`/api/monitors/${id}`)).status).toBe(403); // deleting requires ADMIN
    const policy = { name: 'x', actions: ['NOTIFY_TEAM'], maxAttempts: 1, backoffBaseSeconds: 1, backoffMultiplier: 1, maxBackoffSeconds: 1, actionTimeoutSeconds: 1, verificationChecks: 1 };
    expect((await asMember.post('/api/recovery/policies', policy)).status).toBe(403);
    expect((await asMember.post(`/api/organizations/${admin.orgId}/members`, { email: 'x@example.com', role: 'ADMIN' })).status).toBe(403);
    expect((await asViewer.get('/api/audit-logs')).status).toBe(200);
    expect((await a.delete(`/api/monitors/${id}`)).status).toBe(204);
  });

  it('rejects SSRF targets and unsafe configurations when saving monitors', async () => {
    const s = await registerUser(t.app);
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
      'http://127.0.0.1:8080/',
      'file:///etc/passwd',
      'http://[::1]/',
      'http://postgres:5432/',
      'http://0x7f000001/',
      'gopher://example.com/',
    ]) {
      const res = await as(s).post('/api/monitors', monitorBody({ url }));
      expect(res.status, url).toBe(400);
      expect(res.body.code).toBe('BAD_REQUEST');
    }
    expect((await as(s).post('/api/monitors', monitorBody({ url: 'https://example.com/health', httpMethod: 'POST' }))).status).toBe(400);
    expect((await as(s).post('/api/monitors', monitorBody({ checkIntervalSeconds: 1 }))).status).toBe(400);
    // Webhook channels get the same protection.
    const hook = await as(s).post('/api/notifications/channels', { name: 'meta', type: 'WEBHOOK', config: { webhookUrl: 'http://169.254.169.254/' } });
    expect(hook.status).toBe(400);
  });

  it('scopes API keys to their organization', async () => {
    const admin = await registerUser(t.app);
    const other = await registerUser(t.app);
    const created = await as(admin).post(`/api/organizations/${admin.orgId}/api-keys`, { name: 'CI', role: 'MEMBER' });
    expect(created.status).toBe(201);
    const secret: string = created.body.secret;
    expect(secret.startsWith('so_')).toBe(true);
    expect(JSON.stringify((await as(admin).get(`/api/organizations/${admin.orgId}/api-keys`)).body)).not.toContain(secret);

    const req = (await import('supertest')).default;
    expect((await req(t.app).get('/api/monitors').set('X-API-Key', secret)).body.message).toBe('Missing header X-Organization-Id');
    const ok = await req(t.app).get('/api/monitors').set('X-API-Key', secret).set('X-Organization-Id', admin.orgId);
    expect(ok.status).toBe(200);
    const mismatch = await req(t.app).get('/api/monitors').set('X-API-Key', secret).set('X-Organization-Id', other.orgId);
    expect(mismatch.status).toBe(403);
    expect((await req(t.app).get('/api/monitors').set('X-API-Key', 'so_invalid')).status).toBe(401);
    // Account endpoints need a human session.
    expect((await req(t.app).get('/api/auth/me').set('X-API-Key', secret)).status).toBe(403);

    const keyId = created.body.key.id;
    expect((await as(admin).delete(`/api/organizations/${admin.orgId}/api-keys/${keyId}`)).status).toBe(204);
    expect((await req(t.app).get('/api/monitors').set('X-API-Key', secret).set('X-Organization-Id', admin.orgId)).status).toBe(401);
  });
});
