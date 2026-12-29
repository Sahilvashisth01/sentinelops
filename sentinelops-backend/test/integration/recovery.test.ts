import { createHmac } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CheckOutcome } from '../../src/monitoring/checkEvaluator.js';
import { EVENTS_CHANNEL } from '../../src/realtime/eventPublisher.js';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { TargetServer } from '../support/target.js';
import { until } from '../support/wait.js';

const failure: CheckOutcome = { result: 'FAILURE', failureType: 'HTTP_5XX', message: 'HTTP 503', httpStatus: 503, responseTimeMs: 20, responseSize: 0 };
const TERMINAL = ['SUCCEEDED', 'FAILED', 'ESCALATED', 'CANCELLED', 'REJECTED'];

describe('autonomous recovery engine (real PostgreSQL + Redis, local service and webhooks)', () => {
  let target: TargetServer;
  let t: TestApp;
  let t2: TestApp;
  let s: Session;
  let sub: Redis;
  const published: { type: string; payload: Record<string, unknown> }[] = [];
  /** Health of the fake service per path: /svc-<key> is healthy when healthy.has(key). */
  const healthy = new Set<string>();
  let seq = 0;

  beforeAll(async () => {
    target = await new TargetServer().start();
    const env = { SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}` };
    const opts = { recovery: { verificationSpacingMs: 10, pollIntervalMs: 50 } };
    t = createTestApp(env, opts);
    t2 = createTestApp(env, opts);
    s = await registerUser(t.app);
    // Executions left behind by earlier test files must not be claimed by this file's runners.
    await t.ctx.prisma.recoveryExecution.updateMany({
      where: { organizationId: { not: s.orgId }, status: { in: ['SCHEDULED', 'RUNNING', 'PENDING_APPROVAL'] } },
      data: { status: 'CANCELLED', finishedAt: new Date(), nextRunAt: null, leaseUntil: null },
    });
    sub = new Redis({ host: t.ctx.config.redis.host, port: t.ctx.config.redis.port, db: t.ctx.config.redis.db });
    await sub.subscribe(EVENTS_CHANNEL);
    sub.on('message', (_c, msg) => published.push(JSON.parse(msg)));
  });
  afterAll(async () => {
    sub.disconnect();
    await t2.close();
    await t.close();
    await target.stop();
  });
  beforeEach(() => {
    target.requests.length = 0;
  });

  const as = () => api(t.app, s);

  /** A fake service at /svc-<key> plus webhooks: /heal-<key> fixes it, /noop-<key> accepts but fixes nothing. */
  function service() {
    const key = String(++seq);
    target.on(`/svc-${key}`, () => (healthy.has(key) ? { status: 200, body: 'ok' } : { status: 503, body: 'down' }));
    target.on(`/heal-${key}`, () => {
      healthy.add(key);
      return { status: 202, body: 'restarting' };
    });
    target.on(`/noop-${key}`, { status: 200 });
    return { key, svc: target.url(`/svc-${key}`), heal: target.url(`/heal-${key}`), noop: target.url(`/noop-${key}`) };
  }

  async function policy(o: Record<string, unknown> = {}) {
    const res = await as().post('/api/recovery/policies', {
      name: `policy-${++seq}`,
      minSeverity: 'INFO',
      actions: ['RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM'],
      initialDelaySeconds: 0,
      maxAttempts: 3,
      backoffBaseSeconds: 10,
      backoffMultiplier: 2,
      maxBackoffSeconds: 300,
      cooldownSeconds: 0,
      actionTimeoutSeconds: 5,
      verificationChecks: 2,
      verificationDelaySeconds: 0,
      requiresApproval: false,
      webhookIdempotent: false,
      escalateOnFailure: true,
      ...o,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }

  async function monitor(url: string, policyId: string | null, o: Record<string, unknown> = {}) {
    const res = await as().post('/api/monitors', monitorBody({ url, failureThreshold: 1, recoveryThreshold: 2, recoveryPolicyId: policyId, timeoutMs: 3000, ...o }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }

  const fail = (monitorId: string, app = t) =>
    app.modules.detection.recordScheduledCheck(monitorId, `${monitorId}:${++seq}`, 'w', { outcome: failure, startedAt: new Date(), completedAt: new Date(), durationMs: 1, retries: 0 });
  const incidentOf = async (monitorId: string) => (await t.ctx.prisma.incident.findFirst({ where: { monitorId }, orderBy: { number: 'desc' } }))!;
  const executionOf = async (incidentId: string) => (await t.ctx.prisma.recoveryExecution.findFirst({ where: { incidentId }, orderBy: { createdAt: 'desc' } }))!;
  const steps = (executionId: string) => t.ctx.prisma.recoveryStep.findMany({ where: { executionId }, orderBy: { createdAt: 'asc' } });
  const timeline = async (incidentId: string) => (await t.ctx.prisma.incidentEvent.findMany({ where: { incidentId }, orderBy: { createdAt: 'asc' } })).map((e) => `${e.type}: ${e.message}`);

  /** Makes the execution due and lets the runner process phases until it reaches a terminal (or waiting) state. */
  async function drive(executionId: string, maxPhases = 12, app = t) {
    for (let i = 0; i < maxPhases; i++) {
      const e = (await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: executionId } }))!;
      if (TERMINAL.includes(e.status) || e.status === 'PENDING_APPROVAL') return e;
      if (e.status === 'SCHEDULED') await t.ctx.prisma.recoveryExecution.update({ where: { id: executionId }, data: { nextRunAt: new Date(Date.now() - 1000) } });
      await app.modules.recoveryRunner.poll();
      await app.modules.recoveryRunner.settle();
    }
    return (await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: executionId } }))!;
  }

  it('runs the allowlisted actions, verifies health and resolves the incident (full autonomous recovery)', async () => {
    const svc = service();
    const p = await policy({ webhookUrl: svc.heal, webhookSecret: 'rsec' });
    const id = await monitor(svc.svc, p);
    const pol = (await t.ctx.prisma.recoveryPolicy.findUnique({ where: { id: p } }))!;
    await fail(id);
    const inc = await incidentOf(id);
    expect(inc.recoveryAction).toBe('RETRY_HEALTH_CHECK,WEBHOOK,NOTIFY_TEAM');
    const exec = await executionOf(inc.id);
    expect(exec).toMatchObject({ status: 'SCHEDULED', phase: 'ACTION', attempt: 0, maxAttempts: 3, policyId: p, monitorId: id });
    expect(await timeline(inc.id)).toContain(`RECOVERY: Recovery policy '${pol.name}' scheduled in 0s (RETRY_HEALTH_CHECK,WEBHOOK,NOTIFY_TEAM)`);

    // Phase 1: actions.
    await t.ctx.prisma.recoveryExecution.update({ where: { id: exec.id }, data: { nextRunAt: new Date(Date.now() - 1000) } });
    expect(await t.modules.recoveryRunner.poll()).toBe(1);
    await t.modules.recoveryRunner.settle();
    let e = (await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec.id } }))!;
    expect(e).toMatchObject({ status: 'SCHEDULED', phase: 'VERIFY', attempt: 1, leaseUntil: null });
    expect(e.startedAt).not.toBeNull();
    expect((await steps(exec.id)).map((x) => [x.action, x.status, x.detail])).toEqual([
      ['RETRY_HEALTH_CHECK', 'FAILED', 'Health check failed: HTTP_5XX HTTP 503 server error'],
      ['WEBHOOK', 'SUCCEEDED', 'Webhook accepted (HTTP 202)'],
      ['NOTIFY_TEAM', 'SUCCEEDED', 'Team notified through configured alert channels'],
    ]);
    const hook = target.requests.find((r) => r.path === `/heal-${svc.key}`)!;
    const payload = JSON.parse(hook.body);
    expect(payload).toMatchObject({ event: 'sentinelops.recovery', executionId: exec.id, incidentId: inc.id, monitorId: id, attempt: 1 });
    expect(hook.headers['idempotency-key']).toBe(`${exec.id}-1`);
    expect(hook.headers['x-sentinelops-event']).toBe('recovery');
    expect(hook.headers['x-sentinelops-signature']).toBe(`sha256=${createHmac('sha256', 'rsec').update(hook.body).digest('hex')}`);
    expect((await incidentOf(id)).recoveryOutcome).toBe('IN_PROGRESS');

    // Phase 2: verification.
    e = await drive(exec.id);
    expect(e).toMatchObject({ status: 'SUCCEEDED', outcomeMessage: 'Service recovered; verified by 2 healthy checks', nextRunAt: null, leaseUntil: null });
    const resolved = await incidentOf(id);
    expect(resolved).toMatchObject({ status: 'RESOLVED', recoveryOutcome: 'RECOVERED' });
    expect(resolved.resolutionNote).toBe('Recovered after automated recovery, verified by 2 consecutive healthy checks');
    expect((await t.ctx.prisma.monitor.findUnique({ where: { id } }))!.status).toBe('UP');
    const checks = await t.ctx.prisma.monitorCheck.findMany({ where: { monitorId: id, checkKind: 'VERIFICATION' } });
    expect(checks.map((c) => c.executionId).sort()).toEqual([`verify-${exec.id}-1-1`, `verify-${exec.id}-1-2`]);
    expect((await steps(exec.id)).filter((x) => x.action === 'VERIFY').map((x) => x.status)).toEqual(['SUCCEEDED', 'SUCCEEDED']);
    const tl = await timeline(inc.id);
    expect(tl).toContain(`RECOVERY: Automated recovery started (policy '${pol.name}', attempt 1/3)`);
    expect(tl).toContain('RECOVERY: Service recovered; verified by 2 healthy checks');
    // Recovery notifications: in-app items for RECOVERY_STARTED and RECOVERY_SUCCEEDED (no plain INCIDENT_RESOLVED).
    const inbox = (await as().get('/api/notifications/inbox?size=100')).body.items.filter((n: { link: string }) => n.link === `/incidents/${inc.id}`);
    expect(inbox.map((n: { title: string }) => n.title)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\[RECOVERY\] Automated recovery started for /), expect.stringMatching(/recovered after automated recovery$/)]),
    );
    await until(async () => published.filter((x) => x.payload.executionId === exec.id).map((x) => x.type), (v) => v.includes('RECOVERY_STARTED') && v.includes('RECOVERY_COMPLETED'), 5000, 'recovery events');
    // API view of the execution.
    const list = await as().get(`/api/recovery/executions/by-incident/${inc.id}`);
    expect(list.body[0]).toMatchObject({ id: exec.id, status: 'SUCCEEDED', attempt: 1, incidentNumber: Number(inc.number) });
    expect(list.body[0].steps).toHaveLength(5);
  });

  it('retries with exponential backoff and jitter, runs a non-idempotent webhook only once, then escalates', async () => {
    const svc = service();
    const p = await policy({ webhookUrl: svc.noop, maxAttempts: 2, backoffBaseSeconds: 10, verificationChecks: 1 });
    const id = await monitor(svc.svc, p);
    await fail(id);
    const inc = await incidentOf(id);
    const exec = await executionOf(inc.id);
    await drive(exec.id, 2); // actions, then failed verification
    const e = (await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec.id } }))!;
    expect(e).toMatchObject({ status: 'SCHEDULED', phase: 'ACTION', attempt: 1 });
    const delay = e.nextRunAt!.getTime() - Date.now();
    expect(delay).toBeGreaterThan(7000); // 10 s * (0.8 .. 1.2)
    expect(delay).toBeLessThanOrEqual(12_000);
    expect((await timeline(inc.id)).some((x) => /^RECOVERY: Recovery attempt 1 did not restore the service \(HTTP_5XX HTTP 503 server error\)\. Next attempt in (8|9|10|11|12)s$/.test(x))).toBe(true);

    const done = await drive(exec.id);
    expect(done).toMatchObject({ status: 'ESCALATED', attempt: 2, outcomeMessage: 'Recovery failed after 2 attempts: HTTP_5XX HTTP 503 server error. Escalated to administrators.' });
    expect(target.hits(`/noop-${svc.key}`)).toBe(1); // second attempt skipped the non-idempotent webhook
    const attempt2 = (await steps(exec.id)).filter((x) => x.attempt === 2).map((x) => [x.action, x.status, x.detail]);
    expect(attempt2).toContainEqual(['WEBHOOK', 'SKIPPED', 'Webhook is not marked idempotent; it is executed only once per incident']);
    expect(attempt2).toContainEqual(['NOTIFY_TEAM', 'SKIPPED', 'Team already notified']);
    const escalated = await incidentOf(id);
    expect(escalated).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', recoveryOutcome: 'ESCALATED' });
    expect(await timeline(inc.id)).toContain('ESCALATED: Recovery failed after 2 attempts: HTTP_5XX HTTP 503 server error');
    expect(await t.ctx.prisma.auditLog.count({ where: { action: 'INCIDENT_ESCALATED', resourceId: inc.id, actorLabel: 'system' } })).toBe(1);
  });

  it('calls an idempotent webhook on every attempt and marks the execution FAILED when escalation is off', async () => {
    const svc = service();
    const p = await policy({ webhookUrl: svc.noop, maxAttempts: 3, verificationChecks: 1, webhookIdempotent: true, escalateOnFailure: false, actions: ['WEBHOOK'] });
    const id = await monitor(svc.svc, p);
    await fail(id);
    const inc = await incidentOf(id);
    const done = await drive((await executionOf(inc.id)).id, 20);
    expect(done).toMatchObject({ status: 'FAILED', attempt: 3, outcomeMessage: 'Recovery failed after 3 attempts: HTTP_5XX HTTP 503 server error' });
    expect(target.requests.filter((r) => r.path === `/noop-${svc.key}`).map((r) => r.headers['idempotency-key'])).toEqual([1, 2, 3].map((n) => `${done.id}-${n}`));
    expect(await incidentOf(id)).toMatchObject({ severity: 'MAJOR', recoveryOutcome: 'FAILED', status: 'OPEN' });
  });

  it('bounds each action by the policy action timeout', async () => {
    const svc = service();
    target.on(`/slow-${svc.key}`, { status: 200, delayMs: 2500 });
    const p = await policy({ webhookUrl: target.url(`/slow-${svc.key}`), actions: ['WEBHOOK'], actionTimeoutSeconds: 1, maxAttempts: 1, verificationChecks: 1, escalateOnFailure: false });
    const id = await monitor(svc.svc, p);
    await fail(id);
    const exec = await executionOf((await incidentOf(id)).id);
    const t0 = Date.now();
    await drive(exec.id, 1);
    expect(Date.now() - t0).toBeLessThan(2400);
    const [step] = await steps(exec.id);
    expect(step).toMatchObject({ action: 'WEBHOOK', status: 'FAILED', detail: 'Webhook call failed: Request timed out' });
    expect((await drive(exec.id)).status).toBe('FAILED');
  });

  it('waits for an ADMIN approval when required; rejection means nothing runs', async () => {
    const svc = service();
    const p = await policy({ webhookUrl: svc.heal, requiresApproval: true, verificationChecks: 1 });
    const pol = (await t.ctx.prisma.recoveryPolicy.findUnique({ where: { id: p } }))!;
    const id = await monitor(svc.svc, p);
    await fail(id);
    const inc = await incidentOf(id);
    const exec = await executionOf(inc.id);
    expect(exec).toMatchObject({ status: 'PENDING_APPROVAL', nextRunAt: null });
    expect(await timeline(inc.id)).toContain(`RECOVERY: Recovery policy '${pol.name}' is waiting for manual approval`);
    expect(await t.modules.recoveryRunner.poll()).toBe(0);
    expect(target.hits(`/heal-${svc.key}`)).toBe(0);

    // MEMBER cannot approve; another organization cannot even see it.
    const member = await registerUser(t.app);
    await as().post(`/api/organizations/${s.orgId}/members`, { email: member.email, role: 'MEMBER' });
    expect((await api(t.app, { token: member.token, orgId: s.orgId }).post(`/api/recovery/executions/${exec.id}/approve`)).status).toBe(403);
    const stranger = await registerUser(t.app);
    expect((await api(t.app, stranger).post(`/api/recovery/executions/${exec.id}/approve`)).status).toBe(404);
    expect((await api(t.app, stranger).get(`/api/recovery/executions/by-incident/${inc.id}`)).status).toBe(404);

    // Concurrent double approval applies once.
    const results = await Promise.all([as().post(`/api/recovery/executions/${exec.id}/approve`), as().post(`/api/recovery/executions/${exec.id}/approve`)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const done = await drive(exec.id);
    expect(done.status).toBe('SUCCEEDED');
    expect(done.approvedBy).toBe(s.userId);
    expect(target.hits(`/heal-${svc.key}`)).toBe(1);

    // Rejection path
    const svc2 = service();
    const id2 = await monitor(svc2.svc, p);
    await fail(id2);
    const exec2 = await executionOf((await incidentOf(id2)).id);
    expect((await as().post(`/api/recovery/executions/${exec2.id}/reject`)).body.status).toBe('REJECTED');
    expect((await as().post(`/api/recovery/executions/${exec2.id}/approve`)).status).toBe(400);
    expect(await t.modules.recoveryRunner.poll()).toBe(0);
    expect(target.hits(`/heal-${svc2.key}`)).toBe(0);
  });

  it('respects minimum severity, disabled policies and the per-monitor cooldown', async () => {
    const svc = service();
    const critical = await policy({ webhookUrl: svc.heal, minSeverity: 'CRITICAL' });
    const pol = (await t.ctx.prisma.recoveryPolicy.findUnique({ where: { id: critical } }))!;
    const id = await monitor(svc.svc, critical);
    await fail(id); // HTTP 5xx => MAJOR
    const inc = await incidentOf(id);
    expect(await t.ctx.prisma.recoveryExecution.count({ where: { incidentId: inc.id } })).toBe(0);
    expect(await timeline(inc.id)).toContain(`RECOVERY: Recovery policy '${pol.name}' not triggered: severity MAJOR is below CRITICAL`);

    const disabled = await policy({ webhookUrl: svc.heal, enabled: false });
    const id2 = await monitor(service().svc, disabled);
    await fail(id2);
    expect(await t.ctx.prisma.recoveryExecution.count({ where: { monitorId: id2 } })).toBe(0);

    const svc3 = service();
    const cool = await policy({ webhookUrl: svc3.heal, cooldownSeconds: 3600, verificationChecks: 1 });
    const id3 = await monitor(svc3.svc, cool, { recoveryThreshold: 1 });
    await fail(id3);
    const first = await drive((await executionOf((await incidentOf(id3)).id)).id);
    expect(first.status).toBe('SUCCEEDED');
    healthy.delete(svc3.key);
    await fail(id3); // UP -> DOWN again within the cooldown
    const second = await incidentOf(id3);
    expect(second.id).not.toBe(first.incidentId);
    expect(await t.ctx.prisma.recoveryExecution.count({ where: { incidentId: second.id } })).toBe(0);
    expect((await timeline(second.id)).some((x) => x.startsWith('RECOVERY: Automated recovery skipped: policy cooldown active until '))).toBe(true);
  });

  it('creates one execution and runs the webhook once even when detection and runners race in two processes', async () => {
    const svc = service();
    target.on(`/heal-${svc.key}`, () => {
      healthy.add(svc.key);
      return { status: 202, delayMs: 400 };
    });
    const p = await policy({ webhookUrl: svc.heal, verificationChecks: 1 });
    const id = await monitor(svc.svc, p);
    await Promise.all(Array.from({ length: 12 }, (_, i) => fail(id, i % 2 ? t : t2)));
    const inc = await incidentOf(id);
    expect(await t.ctx.prisma.incident.count({ where: { monitorId: id } })).toBe(1);
    const execs = await t.ctx.prisma.recoveryExecution.findMany({ where: { incidentId: inc.id } });
    expect(execs).toHaveLength(1);
    await t.ctx.prisma.recoveryExecution.update({ where: { id: execs[0]!.id }, data: { nextRunAt: new Date(Date.now() - 1000) } });
    // Both runners poll at the same moment: SKIP LOCKED hands the execution to exactly one of them.
    const claimed = await Promise.all([t.modules.recoveryRunner.poll(), t2.modules.recoveryRunner.poll(), t.modules.recoveryRunner.poll(), t2.modules.recoveryRunner.poll()]);
    expect(claimed.reduce((a, b) => a + b, 0)).toBe(1);
    // While the attempt runs, its lease "expires" and the other process re-claims it: the Redis lock per incident
    // makes the second runner hand it back instead of running the actions again.
    await until(() => Promise.resolve(target.hits(`/heal-${svc.key}`)), (n) => n === 1, 5000, 'webhook in flight');
    await t.ctx.prisma.recoveryExecution.update({ where: { id: execs[0]!.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    await Promise.all([t2.modules.recoveryRunner.poll(), t.modules.recoveryRunner.poll()]);
    await Promise.all([t.modules.recoveryRunner.settle(), t2.modules.recoveryRunner.settle()]);
    const done = await drive(execs[0]!.id);
    expect(done.status, JSON.stringify({ done, steps: await steps(done.id) })).toBe('SUCCEEDED');
    expect(target.hits(`/heal-${svc.key}`)).toBe(1);
    expect((await steps(done.id)).filter((x) => x.action === 'WEBHOOK')).toHaveLength(1);
  });

  it('after a worker crash mid-attempt, the replay never repeats a non-idempotent webhook', async () => {
    const svc = service();
    const p = await policy({ webhookUrl: svc.noop, verificationChecks: 1, maxAttempts: 3 });
    const id = await monitor(svc.svc, p);
    await fail(id);
    const exec = await executionOf((await incidentOf(id)).id);
    await drive(exec.id, 1); // attempt 1: webhook called once
    expect(target.hits(`/noop-${svc.key}`)).toBe(1);
    // Simulate: attempt 2 was claimed and its counter persisted, then the worker died (lease expires).
    await t.ctx.prisma.recoveryExecution.update({
      where: { id: exec.id },
      data: { status: 'RUNNING', phase: 'ACTION', attempt: 2, leaseUntil: new Date(Date.now() - 1000) },
    });
    expect(await t2.modules.recoveryRunner.poll()).toBe(1); // another worker picks it up after the lease
    await t2.modules.recoveryRunner.settle();
    const e = (await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec.id } }))!;
    expect(e.attempt).toBe(3);
    expect(target.hits(`/noop-${svc.key}`)).toBe(1);
    // The budget is never exceeded, even when the last attempt was interrupted.
    await t.ctx.prisma.recoveryExecution.update({ where: { id: exec.id }, data: { status: 'RUNNING', phase: 'ACTION', attempt: 3, leaseUntil: new Date(Date.now() - 1000) } });
    await t.modules.recoveryRunner.poll();
    await t.modules.recoveryRunner.settle();
    expect((await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec.id } }))).toMatchObject({
      status: 'ESCALATED',
      attempt: 3,
      outcomeMessage: 'Recovery failed after 3 attempts: last attempt was interrupted. Escalated to administrators.',
    });
  });

  it('cancels pending recovery when the incident resolves on its own', async () => {
    const svc = service();
    const p = await policy({ webhookUrl: svc.heal, initialDelaySeconds: 3600 });
    const id = await monitor(svc.svc, p, { recoveryThreshold: 1 });
    await fail(id);
    const inc = await incidentOf(id);
    const exec = await executionOf(inc.id);
    await t.modules.detection.recordScheduledCheck(id, `${id}:ok`, 'w', {
      outcome: { result: 'SUCCESS', failureType: null, message: null, httpStatus: 200, responseTimeMs: 5, responseSize: 2 },
      startedAt: new Date(),
      completedAt: new Date(),
      durationMs: 1,
      retries: 0,
    });
    expect((await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec.id } }))).toMatchObject({ status: 'CANCELLED', outcomeMessage: 'Incident resolved' });
    // A claimed (RUNNING) execution whose incident is no longer active cancels itself instead of acting.
    const svc2 = service();
    const id2 = await monitor(svc2.svc, p);
    await fail(id2);
    const inc2 = await incidentOf(id2);
    const exec2 = await executionOf(inc2.id);
    await t.ctx.prisma.recoveryExecution.update({ where: { id: exec2.id }, data: { status: 'RUNNING', leaseUntil: new Date(Date.now() + 60_000) } });
    await as().post(`/api/incidents/${inc2.id}/status`, { status: 'RESOLVED', note: 'manual' });
    await t.modules.recoveryRunner.runAttempt(exec2.id);
    expect((await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec2.id } }))).toMatchObject({
      status: 'CANCELLED',
      outcomeMessage: 'Incident already resolved or configuration removed',
    });
    expect(target.hits(`/heal-${svc2.key}`)).toBe(0);
  });

  it('rejects unsafe or unauthorized recovery configuration', async () => {
    expect((await as().post('/api/recovery/policies', { name: 'x', actions: ['WEBHOOK'], initialDelaySeconds: 0, maxAttempts: 1, backoffBaseSeconds: 1, backoffMultiplier: 2, maxBackoffSeconds: 1, cooldownSeconds: 0, actionTimeoutSeconds: 1, verificationChecks: 1, verificationDelaySeconds: 0, requiresApproval: false, webhookIdempotent: false, webhookUrl: 'http://169.254.169.254/latest/meta-data' })).status).toBe(400);
    expect((await as().post('/api/recovery/policies', { name: 'y', actions: ['SHELL'], initialDelaySeconds: 0, maxAttempts: 1, backoffBaseSeconds: 1, backoffMultiplier: 2, maxBackoffSeconds: 1, cooldownSeconds: 0, actionTimeoutSeconds: 1, verificationChecks: 1, verificationDelaySeconds: 0, requiresApproval: false, webhookIdempotent: false })).status).toBe(400);
    const viewer = await registerUser(t.app);
    await as().post(`/api/organizations/${s.orgId}/members`, { email: viewer.email, role: 'MEMBER' });
    const asMember = api(t.app, { token: viewer.token, orgId: s.orgId });
    expect((await asMember.post('/api/recovery/policies', { name: 'z', actions: ['NOTIFY_TEAM'], initialDelaySeconds: 0, maxAttempts: 1, backoffBaseSeconds: 1, backoffMultiplier: 2, maxBackoffSeconds: 1, cooldownSeconds: 0, actionTimeoutSeconds: 1, verificationChecks: 1, verificationDelaySeconds: 0, requiresApproval: false, webhookIdempotent: false })).status).toBe(403);
    expect((await asMember.get('/api/recovery/executions')).status).toBe(200);
  });

  it('drains running attempts on shutdown', async () => {
    const svc = service();
    target.on(`/heal-${svc.key}`, () => {
      healthy.add(svc.key);
      return { status: 202, delayMs: 600 };
    });
    const p = await policy({ webhookUrl: svc.heal, verificationChecks: 1, verificationDelaySeconds: 0 });
    const id = await monitor(svc.svc, p);
    await fail(id);
    const exec = await executionOf((await incidentOf(id)).id);
    await t.ctx.prisma.recoveryExecution.update({ where: { id: exec.id }, data: { nextRunAt: new Date(Date.now() - 1000) } });
    const extra = createTestApp({ SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}` });
    try {
      expect(await extra.modules.recoveryRunner.poll()).toBe(1);
      await extra.modules.recoveryRunner.stop(10_000); // waits for the in-flight attempt
      expect(extra.modules.recoveryRunner.activeExecutions).toBe(0);
      expect((await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec.id } }))).toMatchObject({ status: 'SCHEDULED', phase: 'VERIFY', attempt: 1 });
      expect(await extra.modules.recoveryRunner.poll()).toBe(0); // stopped runners claim nothing
    } finally {
      await extra.close();
    }
    expect((await drive(exec.id)).status).toBe('SUCCEEDED');
  });
});
