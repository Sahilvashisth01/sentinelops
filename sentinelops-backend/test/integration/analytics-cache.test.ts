import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { Seeder } from '../support/seed.js';

/** Phase 9: short-lived Redis cache for check-history aggregates (evidence: load test, see MIGRATION_PLAN). */
describe('analytics aggregate cache', () => {
  let t: TestApp;
  let s: Session;
  let m: string;
  let seed: Seeder;
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  beforeAll(async () => {
    t = createTestApp({ ANALYTICS_CACHE_SECONDS: '30', REDIS_DB: '12' });
    await t.ctx.redis.flushdb();
    seed = new Seeder(t.ctx.prisma);
    s = await registerUser(t.app);
    m = (await api(t.app, s).post('/api/monitors', monitorBody({ name: 'Cached' }))).body.id;
    await seed.checks(s.orgId, m, [
      { at: ago(5), result: 'SUCCESS', ms: 100, status: 200 },
      { at: ago(10), result: 'SUCCESS', ms: 300, status: 200 },
    ]);
  });
  afterAll(() => t.close());
  const a = () => api(t.app, s);

  it('serves named ranges from the cache until it expires, with identical response shapes', async () => {
    const first = await a().get(`/api/analytics/uptime?range=24h&monitorId=${m}`);
    const firstLatency = await a().get(`/api/analytics/latency?range=24h&monitorId=${m}`);
    expect(first.body.summary).toMatchObject({ totalChecks: 2, failed: 0 });
    await seed.checks(s.orgId, m, [{ at: ago(1), result: 'FAILURE', ms: null, status: 503, failureType: 'HTTP_5XX' }]);
    const cached = await a().get(`/api/analytics/uptime?range=24h&monitorId=${m}`);
    expect(cached.body.summary).toEqual(first.body.summary);
    expect(cached.body.series).toEqual(first.body.series);
    expect((await a().get(`/api/analytics/latency?range=24h&monitorId=${m}`)).body).toEqual({ ...firstLatency.body, range: expect.any(Object) });
    // Custom ranges and other ranges are never served stale.
    const from = ago(60).toISOString();
    const to = new Date().toISOString();
    const custom = await a().get(`/api/analytics/uptime?range=custom&from=${from}&to=${to}&monitorId=${m}`);
    expect(custom.body.summary).toMatchObject({ totalChecks: 3, failed: 1 });
    expect((await a().get(`/api/analytics/uptime?range=1h&monitorId=${m}`)).body.summary).toMatchObject({ totalChecks: 3, failed: 1 });
    // Expiry (simulated) brings the new check in.
    for (const k of await t.ctx.redis.keys('sentinel:cache:analytics:*')) await t.ctx.redis.del(k);
    expect((await a().get(`/api/analytics/uptime?range=24h&monitorId=${m}`)).body.summary).toMatchObject({ totalChecks: 3, failed: 1 });
  });

  it('keys by organization: another organization never sees cached numbers', async () => {
    const other = await registerUser(t.app);
    await a().get('/api/analytics/overview');
    const o = await api(t.app, other).get('/api/analytics/overview');
    expect(o.body).toMatchObject({ totalMonitors: 0, totalChecks24h: 0 });
    const keys = await t.ctx.redis.keys('sentinel:cache:analytics:*');
    expect(keys.some((k) => k.includes(s.orgId))).toBe(true);
    expect(keys.some((k) => k.includes(other.orgId))).toBe(true);
  });

  it('keeps open-incident counts live (not cached)', async () => {
    const before = (await a().get('/api/analytics/overview')).body.openIncidents;
    await seed.incident(s.orgId, m, { status: 'OPEN', severity: 'CRITICAL', detectedAt: ago(1) });
    expect((await a().get('/api/analytics/overview')).body.openIncidents).toBe(before + 1);
  });

  it('falls back to PostgreSQL when Redis fails', async () => {
    const q = t.modules.analyticsQueries as unknown as { redis: { get: unknown; set: unknown } };
    const original = { get: q.redis.get, set: q.redis.set };
    const broken = () => Promise.reject(new Error('Connection is closed.'));
    Object.assign(q, { redis: Object.assign(Object.create(Object.getPrototypeOf(q.redis)), q.redis, { get: broken, set: broken }) });
    try {
      const r = await a().get(`/api/analytics/uptime?range=24h&monitorId=${m}`);
      expect(r.status).toBe(200);
      expect(r.body.summary.totalChecks).toBe(3);
    } finally {
      Object.assign(q.redis, original);
    }
  });
});
