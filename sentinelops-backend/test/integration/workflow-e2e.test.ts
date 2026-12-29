import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackground } from '../../src/bootstrap/modules.js';
import { api, monitorBody, registerUser, type Session } from '../support/app.js';
import { TOPIC_EVENTS } from '../../src/realtime/topics.js';
import { RawStomp, startApiNode, type ApiNode } from '../support/realtime.js';
import { TargetServer } from '../support/target.js';
import { until } from '../support/wait.js';

/**
 * The complete autonomous workflow with every background engine running as in production (role "all"):
 * scheduler -> Redis queue -> monitoring worker -> detection -> incident -> alert dispatcher -> recovery runner
 * (webhook) -> verification -> resolution. Nothing is driven by hand. A dashboard client follows it live over
 * STOMP (typed topics), exactly as the React app would.
 */
describe('end-to-end: outage detected, alerted, recovered and resolved by the running engines', () => {
  let target: TargetServer;
  let t: ApiNode;
  let s: Session;
  let live: RawStomp;
  const events = () => live.events().map((e) => e.type);
  let healthy = true;

  beforeAll(async () => {
    target = await new TargetServer().start();
    target.on('/svc', () => (healthy ? { status: 200, body: '{"status":"ok"}' } : { status: 503, body: 'down' }));
    target.on('/restart', () => {
      healthy = true;
      return { status: 202 };
    });
    target.on('/alerts', { status: 200 });
    t = await startApiNode(
      { SENTINELOPS_ROLE: 'all', SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}`, SCHEDULER_TICK_MS: '200', NOTIFICATION_POLL_INTERVAL_MS: '200' },
      {},
      { recovery: { pollIntervalMs: 200, verificationSpacingMs: 50 } },
    );
    s = await registerUser(t.app);
    // Only this test's monitors are due; leftovers of earlier files must not be processed here.
    await t.ctx.prisma.monitor.updateMany({ where: { organizationId: { not: s.orgId } }, data: { active: false } });
    await t.ctx.prisma.notificationEvent.updateMany({ where: { organizationId: { not: s.orgId }, nextAttemptAt: { not: null } }, data: { nextAttemptAt: null, status: 'SUPPRESSED' } });
    await t.ctx.prisma.recoveryExecution.updateMany({ where: { organizationId: { not: s.orgId }, status: { in: ['SCHEDULED', 'RUNNING'] } }, data: { status: 'CANCELLED', nextRunAt: null } });
    live = await RawStomp.connect(t.wsUrl, s.token);
    for (const topic of ['monitors', 'incidents', 'alerts', 'recovery']) await live.subscribed(`/topic/org.${s.orgId}.${topic}`, topic);
    await startBackground(t.ctx, t.modules);
  });
  afterAll(async () => {
    live.close();
    await t.close();
    await target.stop();
  });

  it('runs the whole workflow unattended', { timeout: 90_000 }, async () => {
    const as = api(t.app, s);
    expect((await as.post('/api/notifications/channels', { name: 'ops-hook', type: 'WEBHOOK', config: { webhookUrl: target.url('/alerts') }, minSeverity: 'WARNING', cooldownSeconds: 0 })).status).toBe(201);
    const policy = await as.post('/api/recovery/policies', {
      name: 'restart-service',
      actions: ['RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM'],
      initialDelaySeconds: 0,
      maxAttempts: 2,
      backoffBaseSeconds: 1,
      backoffMultiplier: 2,
      maxBackoffSeconds: 5,
      cooldownSeconds: 0,
      actionTimeoutSeconds: 5,
      verificationChecks: 2,
      verificationDelaySeconds: 0,
      requiresApproval: false,
      webhookUrl: target.url('/restart'),
      webhookIdempotent: false,
      minSeverity: 'WARNING',
    });
    expect(policy.status).toBe(201);
    const created = await as.post('/api/monitors', monitorBody({ url: target.url('/svc'), checkIntervalSeconds: 10, failureThreshold: 2, recoveryThreshold: 2, recoveryPolicyId: policy.body.id }));
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const due = () => t.ctx.prisma.monitor.update({ where: { id }, data: { nextCheckAt: new Date(Date.now() - 1000) } });

    // 1) healthy -> UP
    await due();
    await until(async () => (await t.ctx.prisma.monitor.findUnique({ where: { id } }))!.status, (v) => v === 'UP', 20_000, 'UP');

    // 2) outage: two consecutive failed scheduled checks -> DOWN + incident
    healthy = false;
    for (let i = 0; i < 2; i++) {
      const before = await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id, checkKind: 'SCHEDULED' } });
      await due();
      await until(() => t.ctx.prisma.monitorCheck.count({ where: { monitorId: id, checkKind: 'SCHEDULED' } }), (n) => n > before, 20_000, `failed check ${i + 1}`);
    }
    const incident = await until(() => t.ctx.prisma.incident.findFirst({ where: { monitorId: id } }), (i) => i !== null, 10_000, 'incident');
    expect(incident!).toMatchObject({ severity: 'MAJOR', kind: 'DOWN' });

    // 3) alert delivered, recovery webhook executed, verification passes, incident resolved - all by the engines.
    const resolved = await until(() => t.ctx.prisma.incident.findUnique({ where: { id: incident!.id } }), (i) => i!.status === 'RESOLVED', 40_000, 'resolution');
    expect(resolved!.recoveryOutcome).toBe('RECOVERED');
    expect(target.hits('/restart')).toBe(1);
    const execution = (await t.ctx.prisma.recoveryExecution.findFirst({ where: { incidentId: incident!.id } }))!;
    expect(execution).toMatchObject({ status: 'SUCCEEDED', attempt: 1 });
    expect((await t.ctx.prisma.monitor.findUnique({ where: { id } }))!.status).toBe('UP');
    await until(
      async () => (await t.ctx.prisma.notificationEvent.findMany({ where: { incidentId: incident!.id } })).map((d) => `${d.eventType}:${d.status}`).sort(),
      (v) => JSON.stringify(v) === JSON.stringify(['INCIDENT_OPENED:SENT', 'RECOVERY_STARTED:SENT', 'RECOVERY_SUCCEEDED:SENT']),
      15_000,
      'alerts delivered',
    );
    expect(target.hits('/alerts')).toBe(3);
    const expected = ['MONITOR_STATUS_CHANGED', 'INCIDENT_CREATED', 'RECOVERY_STARTED', 'RECOVERY_UPDATED', 'RECOVERY_COMPLETED', 'INCIDENT_RESOLVED', 'ALERT_DELIVERED'];
    await until(async () => events(), (v) => expected.every((e) => v.includes(e)), 10_000, 'realtime events');
    // each event arrived on its typed topic, once, in publication (id) order
    const msgs = live.messages();
    const topicOf = Object.fromEntries(Object.entries(TOPIC_EVENTS).flatMap(([topic, types]) => types.map((type) => [type, topic])));
    for (const m of msgs) expect([m.event.type, m.headers.subscription]).toEqual([m.event.type, topicOf[m.event.type]]);
    const ids = msgs.map((m) => m.event.id!);
    expect(new Set(ids).size).toBe(ids.length);
    const order = events();
    expect(order.indexOf('INCIDENT_CREATED')).toBeLessThan(order.indexOf('RECOVERY_STARTED'));
    expect(order.indexOf('RECOVERY_STARTED')).toBeLessThan(order.indexOf('RECOVERY_COMPLETED'));
    expect(order.indexOf('RECOVERY_UPDATED')).toBeLessThan(order.indexOf('RECOVERY_COMPLETED'));
    expect(msgs.find((m) => m.event.type === 'RECOVERY_COMPLETED')!.event.payload).toMatchObject({ incidentId: incident!.id, status: 'SUCCEEDED' });
    expect(msgs.find((m) => m.event.type === 'INCIDENT_RESOLVED')!.event.payload).toMatchObject({ incidentId: incident!.id, status: 'RESOLVED' });

    // 4) history and analytics reflect it.
    const detail = await as.get(`/api/incidents/${incident!.id}`);
    const types = detail.body.timeline.map((e: { type: string }) => e.type);
    expect(types[0]).toBe('CREATED');
    expect(types).toContain('RECOVERY');
    expect(types.at(-1)).toBe('RECOVERY');
    expect(types).toContain('RESOLVED');
    const stats = await as.get('/api/recovery/stats?range=24h');
    expect(stats.body).toMatchObject({ total: 1, succeeded: 1, successRate: 1 });
  });
});
