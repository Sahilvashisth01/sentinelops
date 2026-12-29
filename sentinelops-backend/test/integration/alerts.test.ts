import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CheckOutcome } from '../../src/monitoring/checkEvaluator.js';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { TargetServer } from '../support/target.js';
import { freePort } from '../support/wait.js';

const failure = (o: Partial<CheckOutcome> = {}): CheckOutcome => ({
  result: 'FAILURE',
  failureType: 'HTTP_5XX',
  message: 'HTTP 503',
  httpStatus: 503,
  responseTimeMs: 40,
  responseSize: 10,
  ...o,
});
const success: CheckOutcome = { result: 'SUCCESS', failureType: null, message: null, httpStatus: 200, responseTimeMs: 30, responseSize: 2 };

describe('alert generation and delivery (real PostgreSQL + Redis, local webhook endpoints)', () => {
  let target: TargetServer;
  let t: TestApp;
  let t2: TestApp;
  let s: Session;
  let seq = 0;
  let closedPort = 0; // allowed by the SSRF policy, but nothing listens there

  beforeAll(async () => {
    closedPort = await freePort();
    target = await new TargetServer().start();
    target.on('/hook', { status: 200, body: 'ok' });
    target.on('/fail', { status: 500, body: 'nope' });
    target.on('/slow-hook', { status: 200, body: 'ok', delayMs: 300 });
    const env = { SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port},${closedPort}`, CB_FAILURE_THRESHOLD: '3', CB_OPEN_DURATION: '1s' };
    t = createTestApp(env);
    t2 = createTestApp(env);
    s = await registerUser(t.app);
    // Deliveries left behind by earlier test files must not be dispatched here.
    await t.ctx.prisma.notificationEvent.updateMany({ where: { organizationId: { not: s.orgId }, nextAttemptAt: { not: null } }, data: { nextAttemptAt: null, status: 'SUPPRESSED' } });
  });
  afterAll(async () => {
    await t2.close();
    await t.close();
    await target.stop();
  });
  beforeEach(() => {
    target.requests.length = 0;
    t.mail.sent.length = 0;
    t.mail.failWith = undefined;
  });

  const as = () => api(t.app, s);
  async function monitor(o: Record<string, unknown> = {}) {
    const res = await as().post('/api/monitors', monitorBody({ failureThreshold: 1, recoveryThreshold: 1, ...o }));
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function channel(body: Record<string, unknown>) {
    const res = await as().post('/api/notifications/channels', { name: `ch-${++seq}`, minSeverity: 'INFO', cooldownSeconds: 0, ...body });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }
  const record = (id: string, o: CheckOutcome) =>
    t.modules.detection.recordScheduledCheck(id, `${id}:${++seq}`, 'w', { outcome: o, startedAt: new Date(), completedAt: new Date(), durationMs: 1, retries: 0 });
  const deliveries = (where: Record<string, unknown>) => t.ctx.prisma.notificationEvent.findMany({ where, orderBy: { createdAt: 'asc' } });
  /** Runs dispatcher passes until nothing is due any more (bounded). */
  async function drain(app = t) {
    for (let i = 0; i < 10 && (await app.modules.alerts.dispatchOnce()) > 0; i++);
  }
  const disableChannels = () => t.ctx.prisma.notificationChannel.updateMany({ where: { organizationId: s.orgId }, data: { enabled: false } });

  it('generates alerts on open and resolve and delivers them to webhook and e-mail channels', async () => {
    await disableChannels();
    const hook = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook'), secret: 'whsec' } });
    const mail = await channel({ type: 'EMAIL', config: { recipients: ['oncall@example.com'] } });
    const id = await monitor();
    await record(id, failure({ failureType: 'CONNECTION_REFUSED', message: 'Connection refused' }));
    const inc = (await t.ctx.prisma.incident.findFirst({ where: { monitorId: id } }))!;
    const created = await deliveries({ incidentId: inc.id });
    expect(created.map((d) => [d.channelId, d.eventType, d.status])).toEqual(
      expect.arrayContaining([
        [hook, 'INCIDENT_OPENED', 'PENDING'],
        [mail, 'INCIDENT_OPENED', 'PENDING'],
      ]),
    );
    expect(created[0]!.dedupKey).toMatch(new RegExp(`:${inc.id}:INCIDENT_OPENED$`));
    expect(created[0]!.subject).toBe(`[CRITICAL] ${inc.title}`);

    await drain();
    expect((await deliveries({ incidentId: inc.id })).map((d) => d.status)).toEqual(['SENT', 'SENT']);
    const req = target.requests.find((r) => r.path === '/hook')!;
    const body = JSON.parse(req.body);
    expect(body).toMatchObject({ event: 'INCIDENT_OPENED', severity: 'CRITICAL', data: { incidentId: inc.id, monitorId: id } });
    expect(body.message).toContain(`Incident #${inc.number} - OPEN`);
    expect(req.headers['x-sentinelops-event']).toBe('INCIDENT_OPENED');
    expect(req.headers['x-sentinelops-signature']).toBe(`sha256=${createHmac('sha256', 'whsec').update(req.body).digest('hex')}`);
    expect(t.mail.sent).toHaveLength(1);
    expect(t.mail.sent[0]).toMatchObject({ to: ['oncall@example.com'], subject: `[SentinelOps] [CRITICAL] ${inc.title}` });
    expect(await t.ctx.prisma.auditLog.count({ where: { organizationId: s.orgId, action: 'ALERT_DELIVERED', resourceId: { in: created.map((d) => d.id) } } })).toBe(2);

    // Recovery -> resolve alert with the downtime.
    await record(id, success);
    const resolvedAlerts = await deliveries({ incidentId: inc.id, eventType: 'INCIDENT_RESOLVED' });
    expect(resolvedAlerts).toHaveLength(2);
    expect(resolvedAlerts[0]!.subject).toBe(`[RESOLVED] ${inc.title.replace(' is down', ' recovered')}`);
    expect(resolvedAlerts[0]!.body).toMatch(/\nDowntime: \d+s$/);
    await drain();
    expect((await deliveries({ incidentId: inc.id })).every((d) => d.status === 'SENT')).toBe(true);
    expect(target.hits('/hook')).toBe(2);
  });

  it('routes by severity, monitor list and event toggles, and creates in-app notifications', async () => {
    await disableChannels();
    const id = await monitor();
    const other = await monitor();
    const critical = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') }, minSeverity: 'CRITICAL' });
    const routed = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') }, monitorIds: [other] });
    const noOpen = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') }, notifyOnOpen: false });
    const all = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') } });
    await record(id, failure()); // HTTP 5xx => MAJOR
    const inc = (await t.ctx.prisma.incident.findFirst({ where: { monitorId: id } }))!;
    expect(inc.severity).toBe('MAJOR');
    const got = (await deliveries({ incidentId: inc.id })).map((d) => d.channelId);
    expect(got).toEqual([all]);
    expect(got).not.toContain(critical);
    expect(got).not.toContain(routed);
    expect(got).not.toContain(noOpen);
    // notifyOnOpen=false still receives resolutions.
    await record(id, success);
    expect((await deliveries({ incidentId: inc.id, eventType: 'INCIDENT_RESOLVED' })).map((d) => d.channelId).sort()).toEqual([all, noOpen].sort());
    // In-app: one per opted-in member, for both events.
    const inbox = await as().get('/api/notifications/inbox');
    expect(inbox.body.items.filter((n: { link: string }) => n.link === `/incidents/${inc.id}`)).toHaveLength(2);
  });

  it('deduplicates alerts per channel, incident and event type, even when generated concurrently', async () => {
    await disableChannels();
    const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') } });
    const id = await monitor();
    await record(id, failure());
    const inc = (await t.ctx.prisma.incident.findFirst({ where: { monitorId: id } }))!;
    const m = (await t.ctx.prisma.monitor.findUnique({ where: { id } }))!;
    // Ten concurrent re-generations of the same alert from two processes.
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (i % 2 ? t : t2).ctx.prisma.$transaction((tx) => (i % 2 ? t : t2).modules.alerts.notifyIncident(tx, inc, m, 'INCIDENT_OPENED', null, [])),
      ),
    );
    expect(await t.ctx.prisma.notificationEvent.count({ where: { channelId: ch, incidentId: inc.id, eventType: 'INCIDENT_OPENED' } })).toBe(1);
  });

  it('suppresses repeated open alerts inside the cooldown window and for flapping monitors', async () => {
    await disableChannels();
    const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') }, cooldownSeconds: 600 });
    const id = await monitor();
    await record(id, failure());
    await record(id, success);
    await record(id, failure()); // second incident within 10 minutes
    const [first, second] = await deliveries({ channelId: ch, eventType: 'INCIDENT_OPENED' });
    expect(first!.status).toBe('PENDING');
    expect(second).toMatchObject({ status: 'SUPPRESSED', lastError: 'Suppressed: cooldown window of 600s', nextAttemptAt: null });


    // Flapping monitors: the open alert is recorded but suppressed.
    const flappy = await monitor();
    await record(flappy, failure());
    const inc = (await t.ctx.prisma.incident.findFirst({ where: { monitorId: flappy } }))!;
    await t.ctx.prisma.notificationEvent.deleteMany({ where: { incidentId: inc.id } });
    const m = { ...(await t.ctx.prisma.monitor.findUnique({ where: { id: flappy } }))!, flapping: true };
    await t.ctx.prisma.$transaction((tx) => t.modules.alerts.notifyIncident(tx, inc, m, 'INCIDENT_OPENED', null, []));
    expect((await deliveries({ incidentId: inc.id }))[0]).toMatchObject({ status: 'SUPPRESSED', lastError: 'Suppressed: monitor is flapping' });
  });

  it('retries failed deliveries with backoff, records failures, and gives up after maxAttempts', async () => {
    await disableChannels();
    let calls = 0;
    target.on('/flaky', () => (++calls === 1 ? { status: 503 } : { status: 200 }));
    const flaky = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/flaky') } });
    const dead = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/fail') } });
    const id = await monitor();
    await record(id, failure());
    const before = Date.now();
    await t.modules.alerts.dispatchOnce();
    let [f, d] = [(await deliveries({ channelId: flaky }))[0]!, (await deliveries({ channelId: dead }))[0]!];
    expect(f).toMatchObject({ status: 'FAILED', attempts: 1, lastError: 'Endpoint responded with HTTP 503' });
    expect(d).toMatchObject({ status: 'FAILED', attempts: 1, lastError: 'Endpoint responded with HTTP 500' });
    // full-jitter backoff for attempt 1: between 2 s and 10 s
    expect(f.nextAttemptAt!.getTime() - before).toBeGreaterThanOrEqual(2000 - 50);
    expect(f.nextAttemptAt!.getTime() - before).toBeLessThanOrEqual(10_000 + 1000);
    // not due yet: nothing is claimed
    expect(await t.modules.alerts.dispatchOnce()).toBe(0);

    // Make both due again; the flaky endpoint now succeeds.
    await t.ctx.prisma.notificationEvent.updateMany({ where: { channelId: { in: [flaky, dead] } }, data: { nextAttemptAt: new Date() } });
    await t.modules.alerts.dispatchOnce();
    f = (await deliveries({ channelId: flaky }))[0]!;
    expect(f).toMatchObject({ status: 'SENT', attempts: 2, lastError: null, nextAttemptAt: null });

    // Exhaust the dead endpoint (maxAttempts = 5).
    for (let i = 0; i < 6; i++) {
      await t.ctx.prisma.notificationEvent.updateMany({ where: { channelId: dead, nextAttemptAt: { not: null } }, data: { nextAttemptAt: new Date() } });
      await t.modules.alerts.dispatchOnce();
    }
    d = (await deliveries({ channelId: dead }))[0]!;
    expect(d.status).toBe('FAILED');
    expect(d.attempts).toBeLessThanOrEqual(5);
    expect(d.attempts + (d.lastError?.startsWith('Circuit open') ? 1 : 0)).toBeGreaterThanOrEqual(3);
    // The manual retry endpoint re-queues a failed delivery.
    await t.ctx.prisma.notificationEvent.update({ where: { id: d.id }, data: { attempts: 5, nextAttemptAt: null } });
    expect(await t.modules.alerts.dispatchOnce()).toBe(0); // exhausted deliveries are never claimed
    expect((await as().post(`/api/notifications/deliveries/${d.id}/retry`)).status).toBe(202);
    expect((await deliveries({ channelId: dead }))[0]).toMatchObject({ status: 'PENDING', attempts: 0 });
  });

  it('records ALERT_DELIVERY_FAILED once the last attempt fails', async () => {
    await disableChannels();
    const dead = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/fail') } });
    const id = await monitor();
    await record(id, failure());
    const d0 = (await deliveries({ channelId: dead }))[0]!;
    await t.ctx.prisma.notificationEvent.update({ where: { id: d0.id }, data: { attempts: 4 } });
    // Fresh registry state for this channel: a single failure must not be blocked by an open breaker.
    await t.modules.alerts.dispatchOnce();
    const d = (await deliveries({ channelId: dead }))[0]!;
    expect(d).toMatchObject({ status: 'FAILED', attempts: 5, nextAttemptAt: null });
    expect(await t.ctx.prisma.auditLog.count({ where: { action: 'ALERT_DELIVERY_FAILED', resourceId: d.id } })).toBe(1);
  });

  it('opens the channel circuit breaker after repeated failures and defers deliveries without calling the endpoint', async () => {
    await disableChannels();
    target.on('/cb', { status: 502 });
    const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/cb') } });
    const ids = await Promise.all([1, 2, 3, 4, 5].map(() => monitor()));
    for (const id of ids) await record(id, failure());
    await t.modules.alerts.dispatchOnce();
    const rows = await deliveries({ channelId: ch });
    expect(target.hits('/cb')).toBe(3); // CB_FAILURE_THRESHOLD = 3
    const deferred = rows.filter((r) => r.lastError === 'Circuit open for this channel; delivery deferred');
    expect(deferred).toHaveLength(2);
    expect(deferred.every((r) => r.attempts === 0 && r.status === 'FAILED' && r.nextAttemptAt !== null)).toBe(true);
    const snapshot = await import('supertest').then(({ default: request }) =>
      request(t.app).get('/actuator/circuitbreakers').auth('ops', 'it-ops-pass'),
    );
    expect(snapshot.status).toBe(200);
    expect(snapshot.body[`notify:WEBHOOK:${ch}`].state).toBe('OPEN');
    // After the open duration (1 s) a trial call is allowed; success closes the breaker.
    target.on('/cb', { status: 200 });
    await new Promise((r) => setTimeout(r, 1100));
    await t.ctx.prisma.notificationEvent.updateMany({ where: { channelId: ch }, data: { nextAttemptAt: new Date() } });
    await drain();
    expect((await deliveries({ channelId: ch })).every((r) => r.status === 'SENT')).toBe(true);
    expect(t.ctx.breakers.get(`notify:WEBHOOK:${ch}`).currentState()).toBe('CLOSED');
  });

  it('suppresses deliveries of channels that were disabled or deleted meanwhile', async () => {
    await disableChannels();
    const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') } });
    const id = await monitor();
    await record(id, failure());
    await t.ctx.prisma.notificationChannel.update({ where: { id: ch }, data: { enabled: false } });
    await t.modules.alerts.dispatchOnce();
    expect((await deliveries({ channelId: ch }))[0]).toMatchObject({ status: 'SUPPRESSED', lastError: 'Channel removed or disabled' });
    expect(target.hits('/hook')).toBe(0);
  });

  it('delivers each alert exactly once when two dispatcher processes race', async () => {
    await disableChannels();
    const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/slow-hook') } });
    const ids = await Promise.all(Array.from({ length: 8 }, () => monitor()));
    for (const id of ids) await record(id, failure());
    await Promise.all([drain(t), drain(t2), drain(t), drain(t2)]);
    const rows = await deliveries({ channelId: ch });
    expect(rows).toHaveLength(8);
    expect(rows.every((r) => r.status === 'SENT' && r.attempts === 1)).toBe(true);
    expect(target.hits('/slow-hook')).toBe(8);
  });

  it('re-delivers a claim abandoned by a crashed dispatcher after its lease, but never re-sends SENT alerts', async () => {
    await disableChannels();
    const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') } });
    const id = await monitor();
    await record(id, failure());
    const [claimed] = await t.modules.alerts.claimDue(); // claimed, then the process "dies" before delivering
    expect(claimed).toBeDefined();
    expect(await t2.modules.alerts.dispatchOnce()).toBe(0); // still leased (60 s)
    await t.ctx.prisma.notificationEvent.update({ where: { id: claimed! }, data: { nextAttemptAt: new Date(Date.now() - 1000) } }); // lease expired
    expect(await t2.modules.alerts.dispatchOnce()).toBe(1);
    expect((await deliveries({ channelId: ch }))[0]!.status).toBe('SENT');
    // A duplicate delivery request for a SENT alert is a no-op.
    await t.modules.alerts.deliver(claimed!);
    expect(target.hits('/hook')).toBe(1);
  });

  describe('POST /api/notifications/channels/{id}/test', () => {
    it('delivers a real test notification and reports the outcome', async () => {
      const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') } });
      const res = await as().post(`/api/notifications/channels/${ch}/test`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ delivered: true, status: 'SENT' });
      const body = JSON.parse(target.requests.find((r) => r.path === '/hook')!.body);
      expect(body).toMatchObject({ event: 'TEST', subject: 'Test notification from SentinelOps', severity: 'INFO', data: {} });
      expect(body.message).toMatch(/^This is a test alert for channel 'ch-\d+'\. Delivery works!$/);
      expect(await t.ctx.prisma.auditLog.findFirst({ where: { action: 'ALERT_CHANNEL_TESTED', resourceId: ch } })).toMatchObject({ details: 'delivered' });
      const hist = await as().get(`/api/notifications/deliveries?channelId=${ch}`);
      expect(hist.body.content[0]).toMatchObject({ eventType: 'TEST', status: 'SENT', attempts: 1 });
    });

    it('reports failures without pretending success (HTTP error, SMTP error, unreachable host)', async () => {
      const failing = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/fail') } });
      const r1 = await as().post(`/api/notifications/channels/${failing}/test`);
      expect(r1.body).toEqual({ delivered: false, status: 'FAILED', error: 'Endpoint responded with HTTP 500' });
      expect(await t.ctx.prisma.auditLog.findFirst({ where: { action: 'ALERT_CHANNEL_TESTED', resourceId: failing } })).toMatchObject({ details: 'failed: Endpoint responded with HTTP 500' });

      const email = await channel({ type: 'EMAIL', config: { recipients: ['ops@example.com'] } });
      t.mail.failWith = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNECTION' });
      const r2 = await as().post(`/api/notifications/channels/${email}/test`);
      expect(r2.body).toEqual({ delivered: false, status: 'FAILED', error: 'SMTP delivery failed: ECONNECTION' });
      t.mail.failWith = undefined;
      const r3 = await as().post(`/api/notifications/channels/${email}/test`);
      expect(r3.body).toEqual({ delivered: true, status: 'SENT' });
      expect(t.mail.sent[0]).toMatchObject({ to: ['ops@example.com'], subject: '[SentinelOps] Test notification from SentinelOps' });

      // A webhook pointing at a port nothing listens on (allowed by the SSRF policy in this test).
      const down = await channel({ type: 'WEBHOOK', config: { webhookUrl: `http://localhost:${closedPort}/x` } });
      expect((await as().post(`/api/notifications/channels/${down}/test`)).body).toEqual({ delivered: false, status: 'FAILED', error: 'Connection refused' });
      // A webhook whose stored URL is no longer allowed is blocked at send time (SSRF re-validation), not delivered.
      await t.ctx.prisma.notificationChannel.update({ where: { id: down }, data: { configEnc: t.ctx.crypto.encrypt(JSON.stringify({ webhookUrl: 'http://169.254.169.254/latest/meta-data' })) } });
      const r5 = await as().post(`/api/notifications/channels/${down}/test`);
      expect(r5.body.delivered).toBe(false);
      expect(r5.body.error).toMatch(/not allowed|blocked|private|link-local/i);
    });

    it('requires MEMBER and enforces tenant isolation', async () => {
      const ch = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') } });
      const other = await registerUser(t.app);
      expect((await api(t.app, other).post(`/api/notifications/channels/${ch}/test`)).status).toBe(404);
      const viewer = await registerUser(t.app);
      await as().post(`/api/organizations/${s.orgId}/members`, { email: viewer.email, role: 'VIEWER' });
      const asViewer = api(t.app, { token: viewer.token, orgId: s.orgId });
      expect((await asViewer.post(`/api/notifications/channels/${ch}/test`)).status).toBe(403);
      expect((await asViewer.get('/api/notifications/channels')).status).toBe(200);
      expect((await api(t.app, s).post('/api/notifications/channels/00000000-0000-0000-0000-000000000000/test')).status).toBe(404);
      expect((await api(t.app, s).post('/api/notifications/channels/not-a-uuid/test')).status).toBe(400);
    });
  });

  it('keeps detection and incident creation working when alert delivery endpoints are down', async () => {
    await disableChannels();
    await channel({ type: 'WEBHOOK', config: { webhookUrl: `http://localhost:${closedPort}/never` } });
    const id = await monitor();
    await record(id, failure());
    await t.modules.alerts.dispatchOnce();
    const inc = await t.ctx.prisma.incident.findFirst({ where: { monitorId: id } });
    expect(inc?.status).toBe('OPEN');
    const [d] = await deliveries({ incidentId: inc!.id });
    expect(d).toMatchObject({ status: 'FAILED', lastError: 'Connection refused', attempts: 1 });
  });

  it('the dispatcher loop drains a backlog larger than one batch without waiting a poll interval per batch', async () => {
    await disableChannels();
    const hook = await channel({ type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') } });
    const monitorIds: string[] = [];
    for (let i = 0; i < 3; i++) monitorIds.push(await monitor({ name: `drain-${i}-${seq}` }));
    // 60 due deliveries (more than two claim batches of 25).
    await t.ctx.prisma.notificationEvent.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        organizationId: s.orgId, channelId: hook, monitorId: monitorIds[i % 3]!, eventType: 'INCIDENT_OPENED', dedupKey: `drain-${seq}-${i}`,
        subject: 'drain', body: 'drain', severity: 'MAJOR', status: 'PENDING', nextAttemptAt: new Date(),
      })),
    });
    const lifecycle = { onStop: () => undefined } as unknown as Parameters<typeof t2.modules.alerts.start>[0];
    t2.modules.alerts.start(lifecycle, 60_000); // a poll interval far longer than the test
    try {
      const deadline = Date.now() + 15_000;
      let sent = 0;
      while (Date.now() < deadline && (sent = await t.ctx.prisma.notificationEvent.count({ where: { dedupKey: { startsWith: `drain-${seq}-` }, status: 'SENT' } })) < 60) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(sent).toBe(60);
    } finally {
      await t2.modules.alerts.stop();
    }
  });
});
