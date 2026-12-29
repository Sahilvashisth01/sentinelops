import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { expectShape } from '../support/shapes.js';
import { TargetServer } from '../support/target.js';

/** POST /api/monitors/test and POST /api/monitors/{id}/test against the Java contract (TestResult DTO). */
describe('monitor test endpoints', () => {
  let target: TargetServer;
  let t: TestApp;
  let admin: Session;
  let viewer: Session;

  beforeAll(async () => {
    target = await new TargetServer().start();
    target.on('/ok', { status: 200, body: '{"status":"ok"}' });
    target.on('/err', { status: 502 });
    target.on('/auth', { status: 200, body: 'secured' });
    t = createTestApp({ SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}`, RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_TEST_CHECK: '12', RATE_LIMIT_API: '10000' });
    admin = await registerUser(t.app);
    const v = await registerUser(t.app);
    await api(t.app, admin).post(`/api/organizations/${admin.orgId}/members`, { email: v.email, role: 'VIEWER' });
    viewer = { ...v, orgId: admin.orgId };
  });
  afterAll(async () => {
    await t.close();
    await target.stop();
  });

  it('tests a saved monitor: real request, MANUAL check row, audit entry, no health change', async () => {
    const m = (await api(t.app, admin).post('/api/monitors', monitorBody({ url: target.url('/ok'), expectedJsonPath: '$.status', expectedJsonValue: 'ok' }))).body;
    const res = await api(t.app, admin).post(`/api/monitors/${m.id}/test`);
    expect(res.status).toBe(200);
    expectShape(res.body, 'TestResult');
    expect(res.body).toMatchObject({ result: 'SUCCESS', httpStatus: 200, responseSize: 15 });
    expect(res.body.failureType ?? null).toBeNull();
    expect(Object.keys(res.body).sort()).toEqual(['checkedAt', 'httpStatus', 'responseSize', 'responseTimeMs', 'result']); // nulls omitted like Jackson

    const checks = await api(t.app, admin).get(`/api/monitors/${m.id}/checks`);
    expect(checks.body.content).toHaveLength(1);
    expect(checks.body.content[0]).toMatchObject({ kind: 'MANUAL', result: 'SUCCESS' });
    expect(checks.body.content[0].executionId).toMatch(/^manual-[0-9a-f-]{36}$/);
    const after = (await api(t.app, admin).get(`/api/monitors/${m.id}`)).body;
    expect(after.status).toBe('PENDING'); // manual tests never drive detection
    const audit = (await api(t.app, admin).get('/api/audit-logs?size=20')).body.content;
    expect(audit.find((a: { action: string; resourceId: string }) => a.action === 'MONITOR_TESTED' && a.resourceId === m.id)?.details).toBe('SUCCESS');
  });

  it('reports failures with type and sanitized message', async () => {
    const m = (await api(t.app, admin).post('/api/monitors', monitorBody({ url: target.url('/err') }))).body;
    const res = await api(t.app, admin).post(`/api/monitors/${m.id}/test`);
    expect(res.body).toMatchObject({ result: 'FAILURE', failureType: 'HTTP_5XX', message: 'HTTP 502 server error', httpStatus: 502 });
  });

  it('tests an unsaved draft without persisting anything, and reuses stored secrets with existingId', async () => {
    const before = await t.ctx.prisma.monitorCheck.count();
    const draft = await api(t.app, admin).post('/api/monitors/test', monitorBody({ url: target.url('/ok') }));
    expect(draft.status).toBe(200);
    expect(draft.body.result).toBe('SUCCESS');
    expect(await t.ctx.prisma.monitorCheck.count()).toBe(before);

    const saved = (await api(t.app, admin).post('/api/monitors', monitorBody({ url: target.url('/auth'), authType: 'BEARER', auth: { token: 'stored-secret-token' } }))).body;
    // The edit form never receives the secret; the draft omits it and the server fills it in from the saved monitor.
    const edited = await api(t.app, admin).post(`/api/monitors/test?existingId=${saved.id}`, monitorBody({ url: target.url('/auth'), authType: 'BEARER' }));
    expect(edited.body.result).toBe('SUCCESS');
    expect(target.requests.at(-1)!.headers.authorization).toBe('Bearer stored-secret-token');
    // Without existingId the same draft is incomplete.
    expect((await api(t.app, admin).post('/api/monitors/test', monitorBody({ url: target.url('/auth'), authType: 'BEARER' }))).status).toBe(400);
  });

  it('validates drafts (SSRF, schema) and enforces roles and tenancy', async () => {
    const ssrf = await api(t.app, admin).post('/api/monitors/test', monitorBody({ url: 'http://169.254.169.254/latest/meta-data/' }));
    expect(ssrf.status).toBe(400);
    expect(ssrf.body.message).toMatch(/^URL rejected: /);
    expect((await api(t.app, admin).post('/api/monitors/test', { url: target.url('/ok') })).status).toBe(400);
    expect((await api(t.app, viewer).post('/api/monitors/test', monitorBody({ url: target.url('/ok') }))).status).toBe(403);
    const other = await registerUser(t.app);
    const m = (await api(t.app, admin).post('/api/monitors', monitorBody({ url: target.url('/ok') }))).body;
    expect((await api(t.app, other).post(`/api/monitors/${m.id}/test`)).status).toBe(404);
    expect((await api(t.app, other).post(`/api/monitors/test?existingId=${m.id}`, monitorBody({ url: target.url('/ok') }))).status).toBe(404);
  });

  it('rate-limits on-demand checks per user', async () => {
    const s = await registerUser(t.app);
    const m = (await api(t.app, s).post('/api/monitors', monitorBody({ url: target.url('/ok') }))).body;
    const codes: number[] = [];
    for (let i = 0; i < 14; i++) codes.push((await api(t.app, s).post(`/api/monitors/${m.id}/test`)).status);
    expect(codes.slice(0, 12)).toEqual(Array(12).fill(200));
    expect(codes.slice(12)).toEqual([429, 429]);
  });
});
