import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { Seeder } from '../support/seed.js';
import { expectShape } from '../support/shapes.js';

/** Analytics computed in PostgreSQL from real (seeded) check rows: values are asserted exactly. */
describe('analytics REST API', () => {
  let t: TestApp;
  let s: Session;
  let m1: string;
  let m2: string;
  let seed: Seeder;
  beforeAll(async () => {
    t = createTestApp();
    seed = new Seeder(t.ctx.prisma);
    s = await registerUser(t.app);
    m1 = (await api(t.app, s).post('/api/monitors', monitorBody({ name: 'Alpha' }))).body.id;
    m2 = (await api(t.app, s).post('/api/monitors', monitorBody({ name: 'Beta' }))).body.id;
    const now = Date.now();
    const ago = (min: number) => new Date(now - min * 60_000);
    await seed.checks(s.orgId, m1, [
      { at: ago(5), result: 'SUCCESS', ms: 100, status: 200 },
      { at: ago(10), result: 'SUCCESS', ms: 200, status: 200 },
      { at: ago(15), result: 'DEGRADED', ms: 300, status: 200 },
      { at: ago(20), result: 'SUCCESS', ms: 400, status: 200 },
      { at: ago(25), result: 'FAILURE', ms: null, status: 503, failureType: 'HTTP_5XX' },
    ]);
    await seed.checks(s.orgId, m2, [
      { at: ago(120), result: 'FAILURE', ms: null, failureType: 'TIMEOUT' },
      { at: ago(180), result: 'SUCCESS', ms: 1000, status: 200 },
    ]);
    // A resolved incident: failure at -60m, detected at -60m, resolved at -30m.
    await seed.incident(s.orgId, m2, { status: 'RESOLVED', severity: 'MAJOR', detectedAt: ago(60), resolvedAt: ago(30) });
    await seed.incident(s.orgId, m1, { status: 'OPEN', severity: 'CRITICAL', detectedAt: ago(25) });
  });
  afterAll(() => t.close());
  const a = () => api(t.app, s);

  it('builds the overview from real data', async () => {
    const o = await a().get('/api/analytics/overview');
    expect(o.status).toBe(200);
    expectShape(o.body, 'Overview');
    expectShape(o.body.recovery, 'RecoveryStats');
    expect(o.body).toMatchObject({ totalMonitors: 2, pending: 2, openIncidents: 1, totalChecks24h: 7, failedChecks24h: 2 });
    expect(o.body.uptime24h).toBeCloseTo(5 / 7, 9);
    expect(o.body.avgLatency24h).toBeCloseTo((100 + 200 + 300 + 400 + 1000) / 5, 6);
    expect(o.body.recentIncidents).toHaveLength(2);
    expect(o.body.recentChecks).toHaveLength(7);
    expect(o.body.monitorNames).toEqual({ [m1]: 'Alpha', [m2]: 'Beta' });
  });

  it('computes uptime, error rate and series per range and monitor', async () => {
    const h = await a().get(`/api/analytics/uptime?range=1h&monitorId=${m1}`);
    expectShape(h.body, 'UptimeResponse');
    expectShape(h.body.range, 'RangeInfo');
    expect(h.body.range.source).toBe('raw');
    expect(h.body.summary).toMatchObject({ totalChecks: 5, successful: 3, degraded: 1, failed: 1 });
    expect(h.body.summary.uptime).toBeCloseTo(0.8, 9);
    expect(h.body.summary.errorRate).toBeCloseTo(0.2, 9);
    const points = h.body.series.filter((p: { total: number }) => p.total > 0);
    expect(points.reduce((n: number, p: { total: number }) => n + p.total, 0)).toBe(5);
    for (const p of h.body.series) expectShape(p, 'UptimePoint');

    const day = await a().get('/api/analytics/uptime?range=24h');
    expect(day.body.summary.totalChecks).toBe(7);
    // The resolved incident on m2 overlapped the range for 30 minutes.
    expect(day.body.summary.downtimeSeconds).toBeGreaterThanOrEqual(1800);
  });

  it('computes latency percentiles with percentile_cont', async () => {
    const l = await a().get(`/api/analytics/latency?range=1h&monitorId=${m1}`);
    expectShape(l.body, 'LatencyResponse');
    expect(l.body.summary.avg).toBeCloseTo(250, 6);
    expect(l.body.summary.p50).toBeCloseTo(250, 6);
    expect(l.body.summary.p95).toBeCloseTo(385, 6);
    expect(l.body.summary.p99).toBeCloseTo(397, 6);
    expect(l.body.summary.max).toBe(400);
    for (const p of l.body.series) expectShape(p, 'LatencyPoint');
  });

  it('reports incident frequency, MTTD and MTTR', async () => {
    const i = await a().get('/api/analytics/incidents?range=24h');
    expectShape(i.body, 'IncidentAnalytics');
    expect(i.body).toMatchObject({ total: 2, active: 1, resolved: 1 });
    expect(i.body.bySeverity).toMatchObject({ MAJOR: 1, CRITICAL: 1 });
    expect(i.body.mttdSeconds).toBe(0);
    expect(i.body.mttrSeconds).toBeCloseTo(1800, 0);
    const forM1 = await a().get(`/api/analytics/incidents?range=24h&monitorId=${m1}`);
    expect(forM1.body.total).toBe(1);
  });

  it('serves recovery and per-monitor performance analytics', async () => {
    const r = await a().get('/api/analytics/recovery?range=7d');
    expectShape(r.body, 'RecoveryAnalytics');
    const perf = await a().get('/api/analytics/monitors?range=24h');
    for (const p of perf.body) expectShape(p, 'MonitorPerformance');
    const alpha = perf.body.find((p: { monitorId: string }) => p.monitorId === m1);
    expect(alpha).toMatchObject({ name: 'Alpha', totalChecks: 5, incidents: 1 });
    expect(alpha.uptime).toBeCloseTo(0.8, 9);
  });

  it('uses hourly rollups for long ranges once they are refreshed', async () => {
    const before = await a().get('/api/analytics/uptime?range=7d');
    expect(before.body.range.source).toBe('hourly_rollup');
    await t.modules.analyticsQueries.refreshRollups(new Date(Date.now() - 2 * 86400_000));
    const after = await a().get('/api/analytics/uptime?range=7d');
    expect(after.body.summary.totalChecks).toBe(7);
    expect(after.body.summary.uptime).toBeCloseTo(5 / 7, 9);
    // Refreshing is idempotent.
    await t.modules.analyticsQueries.refreshRollups(new Date(Date.now() - 2 * 86400_000));
    expect((await a().get('/api/analytics/uptime?range=30d')).body.summary.totalChecks).toBe(7);
  });

  it('validates ranges like the Java TimeRange', async () => {
    expect((await a().get('/api/analytics/uptime?range=2y')).body.message).toBe('range must be one of 1h, 24h, 7d, 30d, custom');
    expect((await a().get('/api/analytics/uptime?range=custom')).body.message).toBe('custom range requires from and to');
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    expect((await a().get(`/api/analytics/uptime?range=custom&from=${iso(now)}&to=${iso(now - 1000)}`)).body.message).toBe('from must be before to');
    expect((await a().get(`/api/analytics/uptime?range=custom&from=${iso(now - 91 * 86400_000)}&to=${iso(now)}`)).body.message).toBe('range may not exceed 90 days');
    const custom = await a().get(`/api/analytics/uptime?range=custom&from=${iso(now - 30 * 60_000)}&to=${iso(now)}`);
    expect(custom.status).toBe(200);
    expect(custom.body.summary.totalChecks).toBe(5);
    expect((await a().get('/api/analytics/uptime?from=yesterday')).status).toBe(400);
  });
});
