import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { Seeder } from '../support/seed.js';
import { expectPage, expectShape } from '../support/shapes.js';

describe('monitor REST API', () => {
  let t: TestApp;
  let s: Session;
  let seed: Seeder;
  beforeAll(async () => {
    t = createTestApp();
    s = await registerUser(t.app);
    seed = new Seeder(t.ctx.prisma);
  });
  afterAll(() => t.close());
  const a = () => api(t.app, s);

  it('creates, reads, updates and deletes a monitor with the frontend contract', async () => {
    const created = await a().post('/api/monitors', monitorBody({ name: 'Orders', description: 'orders svc', headers: [{ name: 'X-Trace', value: 'abc' }], expectedStatusCodes: '200-299,304' }));
    expect(created.status).toBe(201);
    expectShape(created.body, 'Monitor');
    expect(created.body).toMatchObject({ name: 'Orders', status: 'PENDING', active: true, httpMethod: 'GET', expectedStatusCodes: '200-299,304', authType: 'NONE', authConfigured: false });
    expect(created.body.headers).toEqual([{ name: 'X-Trace', maskedValue: '••••••' }]);
    expect(created.body.nextCheckAt).toBeTruthy();

    const id = created.body.id;
    const got = await a().get(`/api/monitors/${id}`);
    expectShape(got.body, 'Monitor');

    const upd = await a().put(`/api/monitors/${id}`, monitorBody({ name: 'Orders v2', checkIntervalSeconds: 120, authType: 'BASIC', auth: { username: 'u', password: 'p' } }));
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ name: 'Orders v2', checkIntervalSeconds: 120, authType: 'BASIC', authConfigured: true });
    expect(JSON.stringify(upd.body)).not.toContain('"p"');

    const list = await a().get('/api/monitors?search=orders');
    expectPage(list.body, 'MonitorSummary');
    expect(list.body.content.map((m: { id: string }) => m.id)).toContain(id);

    expect((await a().delete(`/api/monitors/${id}`)).status).toBe(204);
    expect((await a().get(`/api/monitors/${id}`)).status).toBe(404);
    expect((await a().get(`/api/monitors/${id}`)).body.code).toBe('NOT_FOUND');
  });

  it('pauses, resumes, duplicates and bulk-toggles monitors', async () => {
    const m1 = (await a().post('/api/monitors', monitorBody())).body;
    const m2 = (await a().post('/api/monitors', monitorBody())).body;
    const paused = await a().post(`/api/monitors/${m1.id}/pause`);
    expect(paused.body).toMatchObject({ active: false, status: 'PAUSED' });
    expect(paused.body.nextCheckAt ?? null).toBeNull();
    const resumed = await a().post(`/api/monitors/${m1.id}/resume`);
    expect(resumed.body).toMatchObject({ active: true, status: 'PENDING' });
    expect(resumed.body.nextCheckAt).toBeTruthy();

    const dup = await a().post(`/api/monitors/${m1.id}/duplicate`);
    expect(dup.status).toBe(201);
    expect(dup.body.name).toBe(`${m1.name} (copy)`);
    expect(dup.body.id).not.toBe(m1.id);

    expect((await a().post('/api/monitors/bulk/pause', { ids: [m1.id, m2.id] })).body).toEqual({ updated: 2 });
    // Java counts every owned monitor in the request, even if it was already paused.
    expect((await a().post('/api/monitors/bulk/pause', { ids: [m1.id] })).body).toEqual({ updated: 1 });
    expect((await a().post('/api/monitors/bulk/resume', { ids: [m1.id, m2.id] })).body).toEqual({ updated: 2 });
    const bad = await a().post('/api/monitors/bulk/pause', { ids: [] });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0].field).toBe('ids');

    const filtered = await a().get('/api/monitors?status=PENDING&size=100');
    expect(filtered.body.content.every((m: { status: string }) => m.status === 'PENDING')).toBe(true);
    const audit = (await a().get('/api/audit-logs?size=100')).body.content.map((x: { action: string }) => x.action);
    expect(audit).toEqual(expect.arrayContaining(['MONITOR_CREATED', 'MONITOR_PAUSED', 'MONITOR_RESUMED']));
  });

  it('sorts by every allowed property and rejects unknown sort keys safely', async () => {
    for (const sort of ['name,asc', 'status,desc', 'createdAt,desc', 'lastCheckedAt,asc', 'lastCheckedAt,desc', 'lastResponseTimeMs,desc']) {
      const res = await a().get(`/api/monitors?sort=${sort}`);
      expect(res.status, sort).toBe(200);
    }
    // Unknown properties are rejected by the allowlist (no sort injection), exactly as in Java.
    const inj = await a().get('/api/monitors?sort=password_hash,asc');
    expect(inj.status).toBe(400);
    expect(inj.body.message).toBe('Unsupported sort property: password_hash');
    expect((await a().get('/api/monitors?page=-1')).status).toBe(400);
    const big = await a().get('/api/monitors?size=1000');
    expect(big.body.size).toBe(100);
  });

  it('pages monitoring checks and reports uptime24h', async () => {
    const m = (await a().post('/api/monitors', monitorBody())).body;
    const now = Date.now();
    await seed.checks(s.orgId, m.id, [
      { at: new Date(now - 60_000), result: 'SUCCESS', ms: 120, status: 200 },
      { at: new Date(now - 120_000), result: 'FAILURE', ms: null, failureType: 'TIMEOUT' },
      { at: new Date(now - 180_000), result: 'SUCCESS', ms: 80, status: 200 },
      { at: new Date(now - 240_000), result: 'DEGRADED', ms: 3000, status: 200 },
    ]);
    const checks = await a().get(`/api/monitors/${m.id}/checks?size=2`);
    expectPage(checks.body, 'Check');
    expect(checks.body.totalElements).toBe(4);
    expect(checks.body.content[0].result).toBe('SUCCESS');
    const second = await a().get(`/api/monitors/${m.id}/checks?size=2&page=1`);
    expect(second.body.content[0].failureType ?? null).toBeNull();
    expect(second.body.content[1].result).toBe('DEGRADED');
    const all = await a().get(`/api/monitors/${m.id}/checks`);
    expect(all.body.content[1]).toMatchObject({ result: 'FAILURE', failureType: 'TIMEOUT' });

    const summary = (await a().get('/api/monitors?size=100')).body.content.find((x: { id: string }) => x.id === m.id);
    // Uptime counts DEGRADED as up (documented rule): 3 of 4 checks.
    expect(summary.uptime24h).toBeCloseTo(0.75, 9); // fraction, DEGRADED counts as up (Java rule)
  });

  it('applies the Java validation rules', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ name: '' }, 'name'],
      [{ url: '' }, 'url'],
      [{ checkIntervalSeconds: 5 }, ''],
      [{ timeoutMs: 10 }, 'timeoutMs'],
      [{ expectedStatusCodes: '99' }, ''],
      [{ expectedStatusCodes: 'abc' }, ''],
      [{ headers: [{ name: 'Host', value: 'evil' }] }, ''],
      [{ authType: 'BEARER' }, ''],
      [{ httpMethod: 'DELETE' }, ''],
    ];
    for (const [patch, field] of cases) {
      const res = await a().post('/api/monitors', monitorBody(patch));
      expect(res.status, JSON.stringify(patch)).toBe(400);
      if (field) expect(res.body.errors?.map((e: { field: string }) => e.field), JSON.stringify(patch)).toContain(field);
    }
    const unsafe = await a().post('/api/monitors', monitorBody({ httpMethod: 'POST', requestBody: '{}' }));
    expect(unsafe.status).toBe(400);
    const safe = await a().post('/api/monitors', monitorBody({ httpMethod: 'POST', postIsSafe: true, requestBody: '{"ping":true}' }));
    expect(safe.status).toBe(201);
  });

  it('detects concurrent edits with optimistic locking', async () => {
    const m = (await a().post('/api/monitors', monitorBody())).body;
    const [r1, r2] = await Promise.all([
      a().put(`/api/monitors/${m.id}`, monitorBody({ name: 'A' })),
      a().put(`/api/monitors/${m.id}`, monitorBody({ name: 'B' })),
    ]);
    const statuses = [r1.status, r2.status].sort();
    // Either both serialize cleanly or the loser gets the Java 409 CONCURRENT_MODIFICATION.
    expect(statuses[0]).toBe(200);
    if (statuses[1] !== 200) {
      expect(statuses[1]).toBe(409);
      expect([r1.body.code, r2.body.code]).toContain('CONCURRENT_MODIFICATION');
    }
    const row = await t.ctx.prisma.monitor.findUnique({ where: { id: m.id } });
    expect(['A', 'B']).toContain(row!.name);
  });

  it('requires authentication and the organization header', async () => {
    expect((await request(t.app).get('/api/monitors')).status).toBe(401);
    const noOrg = await api(t.app, { token: s.token }).get('/api/monitors');
    expect(noOrg.status).toBe(400);
    expect(noOrg.body.message).toBe('Missing header X-Organization-Id');
    const badOrg = await request(t.app).get('/api/monitors').set('Authorization', `Bearer ${s.token}`).set('X-Organization-Id', 'nope');
    expect(badOrg.body.message).toBe('Invalid X-Organization-Id');
  });
});
