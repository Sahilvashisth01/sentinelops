import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Tx } from '../../src/config/prisma.js';
import type { Monitor } from '../../src/generated/prisma/client.js';
import type { CheckOutcome } from '../../src/monitoring/checkEvaluator.js';
import type { ExecutedCheck } from '../../src/monitoring/checkRunner.js';
import type { IncidentKind, IncidentLifecycle, PendingEvent } from '../../src/monitoring/detectionEngine.js';
import { EVENTS_CHANNEL } from '../../src/realtime/eventPublisher.js';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';

/** Records what detection asks of incident management (the real implementation is ported in Phase 6). */
class SpyLifecycle implements IncidentLifecycle {
  calls: { op: string; monitorId: string; kind?: IncidentKind; failureType?: string | null }[] = [];
  async openOrUpdate(_tx: Tx, m: Monitor, kind: IncidentKind, failureType: string | null, _msg: string | null, _first: Date | null, _p: PendingEvent[]) {
    this.calls.push({ op: 'open', monitorId: m.id, kind, failureType });
  }
  async recordOngoingFailure(_tx: Tx, m: Monitor, failureType: string | null) {
    this.calls.push({ op: 'ongoing', monitorId: m.id, failureType });
  }
  async autoResolve(_tx: Tx, m: Monitor) {
    this.calls.push({ op: 'resolve', monitorId: m.id });
    return true;
  }
  of(id: string, op?: string) {
    return this.calls.filter((c) => c.monitorId === id && (!op || c.op === op));
  }
}

const outcome = (result: CheckOutcome['result'], o: Partial<CheckOutcome> = {}): CheckOutcome => ({
  result,
  failureType: result === 'FAILURE' ? 'HTTP_5XX' : result === 'DEGRADED' ? 'HIGH_LATENCY' : null,
  message: result === 'SUCCESS' ? null : 'msg',
  httpStatus: result === 'FAILURE' ? 503 : 200,
  responseTimeMs: result === 'DEGRADED' ? 3000 : 50,
  responseSize: 10,
  ...o,
});
const executed = (o: CheckOutcome): ExecutedCheck => ({ outcome: o, startedAt: new Date(), completedAt: new Date(), durationMs: 50, retries: 0 });

describe('failure detection state machine (real PostgreSQL)', () => {
  let t: TestApp;
  let s: Session;
  const spy = new SpyLifecycle();
  let seq = 0;
  beforeAll(async () => {
    t = createTestApp({}, { incidentLifecycle: spy });
    s = await registerUser(t.app);
  });
  afterAll(() => t.close());
  beforeEach(() => {
    spy.calls = [];
  });

  async function monitor(failureThreshold = 3, recoveryThreshold = 2, degradedThreshold = 3) {
    const res = await api(t.app, s).post('/api/monitors', monitorBody({ failureThreshold, recoveryThreshold, degradedThreshold }));
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  const record = (id: string, o: CheckOutcome, exec = `${id}:${++seq}`) => t.modules.detection.recordScheduledCheck(id, exec, 'test-worker', executed(o));
  const reload = async (id: string) => (await t.ctx.prisma.monitor.findUnique({ where: { id } }))!;

  it('goes PENDING → UP on the first success and DOWN only after the consecutive-failure threshold', async () => {
    const id = await monitor(3, 2);
    await record(id, outcome('SUCCESS'));
    expect((await reload(id)).status).toBe('UP');
    await record(id, outcome('FAILURE'));
    await record(id, outcome('FAILURE'));
    let m = await reload(id);
    expect(m.status).toBe('UP');
    expect(m.consecutiveFailures).toBe(2);
    expect(spy.of(id, 'open')).toHaveLength(0); // below threshold: no incident
    await record(id, outcome('FAILURE', { failureType: 'TIMEOUT' }));
    m = await reload(id);
    expect(m.status).toBe('DOWN');
    expect(m.lastFailureType).toBe('TIMEOUT');
    expect(m.firstFailureAt).not.toBeNull();
    expect(spy.of(id, 'open')).toEqual([{ op: 'open', monitorId: id, kind: 'DOWN', failureType: 'TIMEOUT' }]);
    // Further failures update the ongoing incident instead of opening new ones.
    await record(id, outcome('FAILURE'));
    await record(id, outcome('FAILURE'));
    expect(spy.of(id, 'open')).toHaveLength(1);
    expect(spy.of(id, 'ongoing')).toHaveLength(2);
  });

  it('recovers only after the consecutive-success threshold', async () => {
    const id = await monitor(1, 3);
    await record(id, outcome('FAILURE'));
    expect((await reload(id)).status).toBe('DOWN');
    await record(id, outcome('SUCCESS'));
    await record(id, outcome('SUCCESS'));
    expect((await reload(id)).status).toBe('DOWN');
    await record(id, outcome('FAILURE')); // resets the streak
    await record(id, outcome('SUCCESS'));
    await record(id, outcome('SUCCESS'));
    expect((await reload(id)).status).toBe('DOWN');
    await record(id, outcome('SUCCESS'));
    const m = await reload(id);
    expect(m.status).toBe('UP');
    expect(m.firstFailureAt).toBeNull();
    expect(spy.of(id, 'resolve')).toHaveLength(1);
  });

  it('opens a DEGRADED (latency) incident after the slow-check threshold and resolves it on fast checks', async () => {
    const id = await monitor(3, 2, 2);
    await record(id, outcome('SUCCESS'));
    await record(id, outcome('DEGRADED'));
    expect((await reload(id)).status).toBe('UP');
    await record(id, outcome('DEGRADED'));
    expect((await reload(id)).status).toBe('DEGRADED');
    expect(spy.of(id, 'open')).toEqual([{ op: 'open', monitorId: id, kind: 'DEGRADED', failureType: 'HIGH_LATENCY' }]);
    await record(id, outcome('DEGRADED'));
    expect(spy.of(id, 'ongoing')).toHaveLength(1);
    await record(id, outcome('SUCCESS'));
    await record(id, outcome('SUCCESS'));
    expect((await reload(id)).status).toBe('UP');
    // Every transition to UP asks incident management to resolve (PENDING → UP included; a no-op without an incident).
    expect(spy.of(id, 'resolve')).toHaveLength(2);
  });

  it('ignores duplicate execution ids (at-least-once delivery is applied once)', async () => {
    const id = await monitor(2, 1);
    expect(await record(id, outcome('FAILURE'), `${id}:dup`)).toBe(true);
    expect(await record(id, outcome('FAILURE'), `${id}:dup`)).toBe(false);
    const m = await reload(id);
    expect(m.consecutiveFailures).toBe(1);
    expect(m.status).toBe('PENDING');
    expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(1);
  });

  it('serialises concurrent results for one monitor: counters are exact and DOWN fires once', async () => {
    const id = await monitor(3, 2);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => record(id, outcome('FAILURE'), `${id}:c${i}`)));
    expect(results.every(Boolean)).toBe(true);
    const m = await reload(id);
    expect(m.consecutiveFailures).toBe(20);
    expect(m.status).toBe('DOWN');
    expect(spy.of(id, 'open')).toHaveLength(1);
    expect(spy.of(id, 'ongoing')).toHaveLength(17);
    // The same 20 executions delivered again by other workers change nothing.
    const again = await Promise.all(Array.from({ length: 20 }, (_, i) => record(id, outcome('FAILURE'), `${id}:c${i}`)));
    expect(again.some(Boolean)).toBe(false);
    expect((await reload(id)).consecutiveFailures).toBe(20);
  });

  it('suppresses incidents during maintenance windows but still tracks status', async () => {
    const id = await monitor(1, 1);
    const now = Date.now();
    await api(t.app, s).post('/api/maintenance-windows', { title: 'deploy', monitorId: id, startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 600_000).toISOString() });
    await record(id, outcome('FAILURE'));
    expect((await reload(id)).status).toBe('DOWN');
    expect(spy.of(id, 'open')).toHaveLength(0);
  });

  it('detects flapping', async () => {
    const id = await monitor(1, 1);
    for (let i = 0; i < 5; i++) {
      await record(id, outcome('FAILURE'));
      await record(id, outcome('SUCCESS'));
    }
    expect((await reload(id)).flapping).toBe(true);
  });

  it('keeps data but skips state changes for monitors paused while a check was in flight', async () => {
    const id = await monitor(1, 1);
    await api(t.app, s).post(`/api/monitors/${id}/pause`);
    expect(await record(id, outcome('FAILURE'))).toBe(true);
    const m = await reload(id);
    expect(m.status).toBe('PAUSED');
    expect(m.consecutiveFailures).toBe(0);
    expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(1);
  });

  it('publishes MONITOR_STATUS_CHANGED / METRICS_UPDATED after commit and bumps the optimistic-lock version', async () => {
    const id = await monitor(3, 1);
    const sub = new Redis({ host: t.ctx.config.redis.host, port: t.ctx.config.redis.port, db: t.ctx.config.redis.db });
    const got: { type: string; payload: { monitorId: string; status: string } }[] = [];
    await sub.subscribe(EVENTS_CHANNEL);
    sub.on('message', (_c, msg) => got.push(JSON.parse(msg)));
    const v0 = (await reload(id)).version;
    await record(id, outcome('SUCCESS'));
    await record(id, outcome('SUCCESS'));
    await new Promise((r) => setTimeout(r, 200));
    await sub.quit();
    const mine = got.filter((e) => e.payload.monitorId === id);
    expect(mine.map((e) => e.type)).toEqual(['MONITOR_STATUS_CHANGED', 'METRICS_UPDATED']);
    expect(mine[0]!.payload.status).toBe('UP');
    expect((await reload(id)).version).toBe(v0 + 2n);
    // A stale edit from the UI now conflicts, as with the JPA @Version column in Java.
  });
});
