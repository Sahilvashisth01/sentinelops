import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckOutcome } from '../../src/monitoring/checkEvaluator.js';
import type { ExecutedCheck } from '../../src/monitoring/checkRunner.js';
import { EVENTS_CHANNEL } from '../../src/realtime/eventPublisher.js';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { sleep, until } from '../support/wait.js';

const outcome = (result: CheckOutcome['result'], o: Partial<CheckOutcome> = {}): CheckOutcome => ({
  result,
  failureType: result === 'FAILURE' ? 'HTTP_5XX' : result === 'DEGRADED' ? 'HIGH_LATENCY' : null,
  message: result === 'SUCCESS' ? null : result === 'FAILURE' ? 'HTTP 503' : 'Response took 3000 ms (limit 2000 ms)',
  httpStatus: result === 'FAILURE' ? 503 : 200,
  responseTimeMs: result === 'DEGRADED' ? 3000 : 40,
  responseSize: 10,
  ...o,
});
const executed = (o: CheckOutcome, startedAt = new Date()): ExecutedCheck => ({ outcome: o, startedAt, completedAt: new Date(), durationMs: 40, retries: 0 });

describe('incident lifecycle driven by failure detection (real PostgreSQL + Redis)', () => {
  let t: TestApp;
  let t2: TestApp; // a second, independent "process" (own Prisma pool and Redis connection)
  let s: Session;
  let sub: Redis;
  const published: { type: string; organizationId: string; payload: Record<string, unknown> }[] = [];
  let seq = 0;

  beforeAll(async () => {
    t = createTestApp();
    t2 = createTestApp();
    s = await registerUser(t.app);
    sub = new Redis({ host: t.ctx.config.redis.host, port: t.ctx.config.redis.port, db: t.ctx.config.redis.db });
    await sub.subscribe(EVENTS_CHANNEL);
    sub.on('message', (_c, msg) => published.push(JSON.parse(msg)));
  });
  afterAll(async () => {
    sub.disconnect();
    await t2.close();
    await t.close();
  });

  async function monitor(o: Record<string, unknown> = {}) {
    const res = await api(t.app, s).post('/api/monitors', monitorBody({ failureThreshold: 3, recoveryThreshold: 2, degradedThreshold: 3, ...o }));
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  const record = (id: string, o: CheckOutcome, app = t) => app.modules.detection.recordScheduledCheck(id, `${id}:${++seq}`, 'test-worker', executed(o));
  const incidentsOf = (monitorId: string) => t.ctx.prisma.incident.findMany({ where: { monitorId }, orderBy: { number: 'asc' } });
  const timeline = (incidentId: string) => t.ctx.prisma.incidentEvent.findMany({ where: { incidentId }, orderBy: { createdAt: 'asc' } });

  it('opens exactly one incident when the failure threshold is reached, with severity, timeline, audit and events', async () => {
    const id = await monitor();
    await record(id, outcome('SUCCESS'));
    await record(id, outcome('FAILURE', { failureType: 'TIMEOUT', message: 'Request timed out' }));
    await record(id, outcome('FAILURE', { failureType: 'TIMEOUT', message: 'Request timed out' }));
    expect(await incidentsOf(id)).toHaveLength(0); // two failures: below the threshold of three
    await record(id, outcome('FAILURE', { failureType: 'TIMEOUT', message: 'Request timed out' }));
    const [inc] = await incidentsOf(id);
    const m = (await t.ctx.prisma.monitor.findUnique({ where: { id } }))!;
    expect(inc).toMatchObject({
      status: 'OPEN',
      kind: 'DOWN',
      severity: 'CRITICAL',
      failureType: 'TIMEOUT',
      rootCauseCategory: 'NETWORK',
      title: `${m.name} is down`,
      description: 'Request timeout: Request timed out',
      failedChecks: 3,
    });
    expect(inc!.firstFailureAt.getTime()).toBe(m.firstFailureAt!.getTime()); // duration counts from the first failed check
    expect(inc!.firstFailureAt.getTime()).toBeLessThan(inc!.firstDetectedAt.getTime());
    const events = await timeline(inc!.id);
    expect(events.map((e) => e.type)).toEqual(['CREATED']);
    expect(events[0]!.message).toBe('Incident opened after 3 consecutive failed checks. Request timeout: Request timed out');
    expect(events[0]!.actorId).toBeNull();
    const audit = await t.ctx.prisma.auditLog.findFirst({ where: { organizationId: s.orgId, action: 'INCIDENT_OPENED', resourceId: inc!.id } });
    expect(audit).toMatchObject({ actorLabel: 'system', details: `#${inc!.number} ${inc!.title}` });
    await until(async () => published.filter((p) => p.type === 'INCIDENT_CREATED' && p.payload.incidentId === inc!.id).length, (n) => n === 1, 5000, 'INCIDENT_CREATED');
    expect(published.find((p) => p.type === 'INCIDENT_CREATED' && p.payload.incidentId === inc!.id)).toMatchObject({
      organizationId: s.orgId,
      payload: { monitorId: id, number: Number(inc!.number), status: 'OPEN', severity: 'CRITICAL' },
    });

    // Further failures update the same incident (deduplication); a new failure type is recorded on the timeline.
    await record(id, outcome('FAILURE', { failureType: 'TIMEOUT' }));
    await record(id, outcome('FAILURE', { failureType: 'CONNECTION_REFUSED', message: 'Connection refused' }));
    const all = await incidentsOf(id);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ failedChecks: 5, failureType: 'CONNECTION_REFUSED', rootCauseCategory: 'NETWORK' });
    expect(all[0]!.lastDetectedAt.getTime()).toBeGreaterThan(inc!.lastDetectedAt.getTime());
    const types = (await timeline(inc!.id)).map((e) => e.message);
    expect(types).toContain('Failure changed to Connection refused: Connection refused');
  });

  it('resolves the incident automatically after the recovery threshold and opens a new one on the next outage', async () => {
    const id = await monitor({ failureThreshold: 2, recoveryThreshold: 2 });
    await record(id, outcome('FAILURE'));
    await record(id, outcome('FAILURE'));
    const [inc] = await incidentsOf(id);
    expect(inc!.severity).toBe('MAJOR'); // HTTP 5xx
    await record(id, outcome('SUCCESS'));
    expect((await incidentsOf(id))[0]!.status).toBe('OPEN'); // one success is not enough
    await sleep(20);
    await record(id, outcome('SUCCESS'));
    const resolved = (await incidentsOf(id))[0]!;
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.resolutionNote).toBe('Recovered: 2 consecutive successful checks');
    expect(resolved.resolvedAt!.getTime()).toBeGreaterThan(resolved.firstFailureAt.getTime());
    const last = (await timeline(inc!.id)).at(-1)!;
    expect(last.type).toBe('RESOLVED');
    expect(last.message).toMatch(/^Recovered: 2 consecutive successful checks \(duration \d+s\)$/);
    expect(await t.ctx.prisma.auditLog.count({ where: { action: 'INCIDENT_RESOLVED', resourceId: inc!.id, actorLabel: 'system' } })).toBe(1);
    const detail = await api(t.app, s).get(`/api/incidents/${inc!.id}`);
    expect(detail.body.incident.durationSeconds).toBe(Math.trunc((resolved.resolvedAt!.getTime() - resolved.firstFailureAt.getTime()) / 1000));
    await until(async () => published.some((p) => p.type === 'INCIDENT_RESOLVED' && p.payload.incidentId === inc!.id), Boolean, 5000, 'INCIDENT_RESOLVED');

    await record(id, outcome('FAILURE'));
    await record(id, outcome('FAILURE'));
    const both = await incidentsOf(id);
    expect(both.map((i) => i.status)).toEqual(['RESOLVED', 'OPEN']);
    expect(both[1]!.number).toBe(both[0]!.number + 1n);
  });

  it('opens a WARNING incident for degradation and upgrades it in place when the monitor goes down', async () => {
    const id = await monitor({ failureThreshold: 2, degradedThreshold: 2 });
    await record(id, outcome('DEGRADED'));
    await record(id, outcome('DEGRADED'));
    let [inc] = await incidentsOf(id);
    expect(inc).toMatchObject({ kind: 'DEGRADED', severity: 'WARNING', failureType: 'HIGH_LATENCY', rootCauseCategory: 'PERFORMANCE', failedChecks: 2 });
    expect(inc!.title).toMatch(/ is degraded$/);
    expect((await timeline(inc!.id))[0]!.message).toMatch(/^Incident opened after 2 consecutive slow checks\. Excessive latency: /);
    await record(id, outcome('FAILURE', { failureType: 'CONNECTION_REFUSED', message: 'Connection refused' }));
    await record(id, outcome('FAILURE', { failureType: 'CONNECTION_REFUSED', message: 'Connection refused' }));
    const all = await incidentsOf(id);
    expect(all).toHaveLength(1);
    inc = all[0];
    expect(inc).toMatchObject({ kind: 'DOWN', severity: 'CRITICAL', failureType: 'CONNECTION_REFUSED', status: 'OPEN' });
    expect(inc!.title).toMatch(/ is down$/);
    expect((await timeline(inc!.id)).map((e) => e.message)).toContain('Monitor went from DEGRADED to DOWN: Connection refused: Connection refused');
  });

  it('never creates incidents inside a maintenance window', async () => {
    const id = await monitor({ failureThreshold: 1 });
    const now = Date.now();
    expect((await api(t.app, s).post('/api/maintenance-windows', { title: 'deploy', monitorId: id, startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 600_000).toISOString() })).status).toBe(201);
    await record(id, outcome('FAILURE'));
    await record(id, outcome('FAILURE'));
    expect((await t.ctx.prisma.monitor.findUnique({ where: { id } }))!.status).toBe('DOWN');
    expect(await incidentsOf(id)).toHaveLength(0);
  });

  it('marks incidents of flapping monitors on the timeline', async () => {
    const id = await monitor({ failureThreshold: 1, recoveryThreshold: 1 });
    // Alternate results until the flapping detector trips (transitions in the recent window).
    for (let i = 0; i < 8; i++) await record(id, outcome(i % 2 === 0 ? 'FAILURE' : 'SUCCESS'));
    expect((await t.ctx.prisma.monitor.findUnique({ where: { id } }))!.flapping).toBe(true);
    await record(id, outcome('FAILURE'));
    const latest = (await incidentsOf(id)).at(-1)!;
    expect((await timeline(latest.id))[0]!.message).toMatch(/\(monitor is flapping\)$/);
  });

  it('creates exactly one incident when many workers in two processes report the same outage concurrently', async () => {
    const id = await monitor({ failureThreshold: 3 });
    // 24 failing results for one monitor, delivered concurrently through two independent connection pools.
    await Promise.all(Array.from({ length: 24 }, (_, i) => record(id, outcome('FAILURE'), i % 2 === 0 ? t : t2)));
    const all = await incidentsOf(id);
    expect(all).toHaveLength(1);
    // Every check was applied exactly once, one at a time: 3 counted when opening + 21 ongoing failures.
    expect(all[0]!.failedChecks).toBe(24);
    expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(24);
    const m = (await t.ctx.prisma.monitor.findUnique({ where: { id } }))!;
    expect(m.consecutiveFailures).toBe(24);
    expect(await t.ctx.prisma.auditLog.count({ where: { action: 'INCIDENT_OPENED', resourceId: all[0]!.id } })).toBe(1);
  });

  it('applies a redelivered check (same execution id) only once', async () => {
    const id = await monitor({ failureThreshold: 1 });
    const e = executed(outcome('FAILURE'));
    const results = await Promise.all([1, 2, 3, 4].map((i) => (i % 2 ? t : t2).modules.detection.recordScheduledCheck(id, `dup-${id}`, `w${i}`, e)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const all = await incidentsOf(id);
    expect(all).toHaveLength(1);
    expect(all[0]!.failedChecks).toBe(1);
  });

  it('allocates gap-free incident numbers per organization under concurrency', async () => {
    const ids = await Promise.all([1, 2, 3, 4, 5, 6].map(() => monitor({ failureThreshold: 1 })));
    await Promise.all(ids.map((id, i) => record(id, outcome('FAILURE'), i % 2 ? t : t2)));
    const numbers = (await t.ctx.prisma.incident.findMany({ where: { organizationId: s.orgId }, select: { number: true } })).map((i) => Number(i.number)).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, i) => i + 1));
  });

  it('supports the manual lifecycle: acknowledge, assign, investigate, comment, resolve and close', async () => {
    const id = await monitor({ failureThreshold: 1, recoveryThreshold: 1 });
    await record(id, outcome('FAILURE'));
    const [inc] = await incidentsOf(id);
    const as = api(t.app, s);
    expect((await as.post(`/api/incidents/${inc!.id}/acknowledge`)).body.incident.status).toBe('ACKNOWLEDGED');
    expect((await as.post(`/api/incidents/${inc!.id}/assign`, { assigneeId: s.userId })).body.incident.assigneeId).toBe(s.userId);
    expect((await as.post(`/api/incidents/${inc!.id}/status`, { status: 'INVESTIGATING', note: 'looking' })).body.incident.status).toBe('INVESTIGATING');
    expect((await as.post(`/api/incidents/${inc!.id}/comments`, { message: 'Rolled back deploy' })).status).toBe(200);
    // Detection keeps updating the acknowledged incident (still active) instead of opening another one.
    await record(id, outcome('FAILURE'));
    expect(await incidentsOf(id)).toHaveLength(1);
    expect((await as.post(`/api/incidents/${inc!.id}/status`, { status: 'CLOSED' })).status).toBe(400); // must be resolved first
    const resolved = await as.post(`/api/incidents/${inc!.id}/status`, { status: 'RESOLVED', note: 'fixed' });
    expect(resolved.body.incident.status).toBe('RESOLVED');
    expect((await as.post(`/api/incidents/${inc!.id}/status`, { status: 'INVESTIGATING' })).status).toBe(400); // no reopening
    expect((await as.post(`/api/incidents/${inc!.id}/status`, { status: 'CLOSED' })).body.incident.status).toBe('CLOSED');
    const types = (await timeline(inc!.id)).map((e) => e.type);
    expect(types).toEqual(['CREATED', 'ACKNOWLEDGED', 'ASSIGNED', 'STATUS_CHANGED', 'COMMENT', 'RESOLVED', 'CLOSED']);
    // Same as Java: while the monitor stays DOWN after a manual resolution, further failures do not reopen anything;
    // a new incident is opened by the next UP -> DOWN transition.
    await record(id, outcome('FAILURE'));
    expect((await incidentsOf(id)).map((i) => i.status)).toEqual(['CLOSED']);
    await record(id, outcome('SUCCESS'));
    await record(id, outcome('FAILURE'));
    expect((await incidentsOf(id)).map((i) => i.status)).toEqual(['CLOSED', 'OPEN']);
    const audits = await t.ctx.prisma.auditLog.findMany({ where: { resourceId: inc!.id }, select: { action: true } });
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining(['INCIDENT_OPENED', 'INCIDENT_ACKNOWLEDGED', 'INCIDENT_ASSIGNED', 'INCIDENT_STATUS_CHANGED', 'INCIDENT_COMMENTED']),
    );
  });

  it('keeps the incident when alert generation fails (savepoint), and discards the partial alert rows', async () => {
    const id = await monitor({ failureThreshold: 1 });
    await api(t.app, s).post('/api/notifications/channels', { name: `hook-${id}`, type: 'WEBHOOK', config: { webhookUrl: 'https://hooks.example.com/x' }, minSeverity: 'INFO' });
    const engine = t.modules.alerts as unknown as { fanOut: (tx: { $executeRawUnsafe(q: string): Promise<number>; notificationEvent: { createMany(a: unknown): Promise<unknown> } }, ...rest: unknown[]) => Promise<void> };
    const original = engine.fanOut;
    engine.fanOut = async function (tx, ...rest) {
      await original.call(this, tx, ...rest); // writes the alert rows...
      await tx.$executeRawUnsafe('SELECT 1/0'); // ...then a database error aborts the (sub)transaction
    };
    try {
      await record(id, outcome('FAILURE'));
    } finally {
      engine.fanOut = original;
    }
    const [inc] = await incidentsOf(id);
    expect(inc).toBeDefined();
    expect(inc!.status).toBe('OPEN');
    expect(await t.ctx.prisma.notificationEvent.count({ where: { incidentId: inc!.id } })).toBe(0);
    expect((await t.ctx.prisma.monitor.findUnique({ where: { id } }))!.status).toBe('DOWN');
  });
});
