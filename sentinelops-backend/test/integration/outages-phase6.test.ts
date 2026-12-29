import { createServer, connect, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import type { CheckOutcome } from '../../src/monitoring/checkEvaluator.js';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { TargetServer } from '../support/target.js';
import { freePort, hasRedisServer, RedisProcess, sleep, until } from '../support/wait.js';

const failure: CheckOutcome = { result: 'FAILURE', failureType: 'CONNECTION_REFUSED', message: 'Connection refused', httpStatus: null, responseTimeMs: null, responseSize: null };
const exec = (o: CheckOutcome) => ({ outcome: o, startedAt: new Date(), completedAt: new Date(), durationMs: 1, retries: 0 });

/** TCP proxy in front of PostgreSQL that can be "unplugged" to simulate a database outage for one app only. */
class PgProxy {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  constructor(
    readonly port: number,
    private readonly upstreamHost: string,
    private readonly upstreamPort: number,
  ) {}
  async start() {
    if (this.server) return;
    this.server = createServer((client) => {
      const upstream = connect(this.upstreamPort, this.upstreamHost);
      for (const s of [client, upstream]) {
        this.sockets.add(s);
        s.on('close', () => this.sockets.delete(s));
        s.on('error', () => s.destroy());
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((r) => this.server!.listen(this.port, '127.0.0.1', () => r()));
  }
  async stop() {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }
}

async function setup(t: TestApp, target: TargetServer, s: Session, policyOverrides: Record<string, unknown> = {}) {
  const as = api(t.app, s);
  await as.post('/api/notifications/channels', { name: `hook-${Date.now()}-${Math.random()}`, type: 'WEBHOOK', config: { webhookUrl: target.url('/hook') }, minSeverity: 'INFO', cooldownSeconds: 0 });
  const p = await as.post('/api/recovery/policies', {
    name: `heal-${Date.now()}-${Math.random()}`,
    actions: ['WEBHOOK'],
    initialDelaySeconds: 0,
    maxAttempts: 2,
    backoffBaseSeconds: 1,
    backoffMultiplier: 2,
    maxBackoffSeconds: 10,
    cooldownSeconds: 0,
    actionTimeoutSeconds: 5,
    verificationChecks: 1,
    verificationDelaySeconds: 0,
    requiresApproval: false,
    webhookIdempotent: false,
    webhookUrl: target.url('/heal'),
    minSeverity: 'INFO',
    ...policyOverrides,
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  const m = await as.post('/api/monitors', monitorBody({ url: target.url('/svc'), failureThreshold: 1, recoveryThreshold: 1, recoveryPolicyId: p.body.id }));
  expect(m.status).toBe(201);
  return m.body.id as string;
}

describe('PostgreSQL outage during incident, alert and recovery processing', () => {
  let target: TargetServer;
  let proxy: PgProxy;
  let t: TestApp; // talks to PostgreSQL through the proxy
  let s: Session;
  let healthy = false;

  beforeAll(async () => {
    target = await new TargetServer().start();
    target.on('/hook', { status: 200 });
    target.on('/svc', () => (healthy ? { status: 200 } : { status: 503 }));
    target.on('/heal', () => {
      healthy = true;
      return { status: 202 };
    });
    const db = new URL(inject('databaseUrl'));
    proxy = new PgProxy(await freePort(), db.hostname, Number(db.port || 5432));
    await proxy.start();
    const viaProxy = new URL(db);
    viaProxy.hostname = '127.0.0.1';
    viaProxy.port = String(proxy.port);
    t = createTestApp({ DATABASE_URL: viaProxy.toString(), SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}` }, { recovery: { verificationSpacingMs: 10 } });
    s = await registerUser(t.app);
    await t.ctx.prisma.notificationEvent.updateMany({ where: { organizationId: { not: s.orgId }, nextAttemptAt: { not: null } }, data: { nextAttemptAt: null, status: 'SUPPRESSED' } });
    await t.ctx.prisma.recoveryExecution.updateMany({ where: { organizationId: { not: s.orgId }, status: { in: ['SCHEDULED', 'RUNNING'] } }, data: { status: 'CANCELLED', nextRunAt: null } });
  });
  afterAll(async () => {
    await proxy.start();
    await t.close();
    await proxy.stop();
    await target.stop();
  });

  it('degrades without crashing while the database is down and resumes from durable state afterwards', async () => {
    const id = await setup(t, target, s);
    await t.modules.detection.recordScheduledCheck(id, `${id}:1`, 'w', exec(failure));
    const inc = (await t.ctx.prisma.incident.findFirst({ where: { monitorId: id } }))!;
    expect(inc.status).toBe('OPEN');
    const execution = (await t.ctx.prisma.recoveryExecution.findFirst({ where: { incidentId: inc.id } }))!;
    expect(execution.status).toBe('SCHEDULED');

    await proxy.stop(); // ---- PostgreSQL unreachable
    expect(await t.modules.alerts.dispatchOnce()).toBe(0);
    expect(await t.modules.recoveryRunner.poll()).toBe(0);
    await expect(t.modules.detection.recordScheduledCheck(id, `${id}:2`, 'w', exec(failure))).rejects.toThrow();
    const health = await t.ctx.health.check();
    expect(health.components?.db?.status).toBe('DOWN');
    expect(target.hits('/hook')).toBe(0);
    expect(target.hits('/heal')).toBe(0);

    await proxy.start(); // ---- PostgreSQL back
    await until(async () => (await t.ctx.health.check()).components?.db?.status, (v) => v === 'UP', 15_000, 'db up');
    // The alert and the recovery execution were durable in PostgreSQL: nothing was lost.
    await until(() => t.modules.alerts.dispatchOnce(), (n) => n > 0, 10_000, 'alerts claimed');
    expect(target.hits('/hook')).toBe(1);
    for (let i = 0; i < 6; i++) {
      await t.ctx.prisma.recoveryExecution.updateMany({ where: { id: execution.id, status: 'SCHEDULED' }, data: { nextRunAt: new Date(Date.now() - 1000) } });
      await t.modules.recoveryRunner.poll();
      await t.modules.recoveryRunner.settle();
    }
    expect((await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: execution.id } }))!.status).toBe('SUCCEEDED');
    expect((await t.ctx.prisma.incident.findUnique({ where: { id: inc.id } }))!.status).toBe('RESOLVED');
    expect(target.hits('/heal')).toBe(1);
  });
});

describe.skipIf(!hasRedisServer)('Redis outage during incident, alert and recovery processing', () => {
  let target: TargetServer;
  let redis: RedisProcess;
  let t: TestApp;
  let s: Session;
  let healthy = false;

  beforeAll(async () => {
    target = await new TargetServer().start();
    target.on('/hook', { status: 200 });
    target.on('/svc', () => (healthy ? { status: 200 } : { status: 503 }));
    target.on('/heal', () => {
      healthy = true;
      return { status: 202 };
    });
    redis = new RedisProcess(await freePort());
    await redis.start();
    t = createTestApp(
      { REDIS_HOST: '127.0.0.1', REDIS_PORT: String(redis.port), REDIS_DB: '0', SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}` },
      { recovery: { verificationSpacingMs: 10 } },
    );
    s = await registerUser(t.app);
    await t.ctx.prisma.notificationEvent.updateMany({ where: { organizationId: { not: s.orgId }, nextAttemptAt: { not: null } }, data: { nextAttemptAt: null, status: 'SUPPRESSED' } });
    await t.ctx.prisma.recoveryExecution.updateMany({ where: { organizationId: { not: s.orgId }, status: { in: ['SCHEDULED', 'RUNNING'] } }, data: { status: 'CANCELLED', nextRunAt: null } });
  });
  afterAll(async () => {
    await t.close();
    await redis.stop();
    await target.stop();
  });

  it('opens the incident, delivers alerts and completes recovery with PostgreSQL alone while Redis is down', async () => {
    const id = await setup(t, target, s);
    await redis.stop(); // ---- Redis unreachable: no events, no locks, no cache
    await sleep(300);
    await t.modules.detection.recordScheduledCheck(id, `${id}:1`, 'w', exec(failure));
    const inc = (await t.ctx.prisma.incident.findFirst({ where: { monitorId: id } }))!;
    expect(inc).toMatchObject({ status: 'OPEN', severity: 'CRITICAL' });
    expect(await t.modules.alerts.dispatchOnce()).toBeGreaterThan(0);
    expect(target.hits('/hook')).toBe(1);
    const execution = (await t.ctx.prisma.recoveryExecution.findFirst({ where: { incidentId: inc.id } }))!;
    for (let i = 0; i < 6; i++) {
      await t.ctx.prisma.recoveryExecution.updateMany({ where: { id: execution.id, status: 'SCHEDULED' }, data: { nextRunAt: new Date(Date.now() - 1000) } });
      await t.modules.recoveryRunner.poll();
      await t.modules.recoveryRunner.settle();
    }
    // The database claim (SKIP LOCKED + lease) guarded the execution; the webhook ran exactly once.
    expect((await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: execution.id } }))!.status).toBe('SUCCEEDED');
    expect((await t.ctx.prisma.incident.findUnique({ where: { id: inc.id } }))).toMatchObject({ status: 'RESOLVED', recoveryOutcome: 'RECOVERED' });
    expect(target.hits('/heal')).toBe(1);
    // The resolution alert is delivered too.
    await t.modules.alerts.dispatchOnce();
    expect(target.hits('/hook')).toBe(2);

    await redis.start(); // ---- Redis back: realtime events flow again
    await until(async () => (await t.ctx.health.check()).components?.redis?.status, (v) => v === 'UP', 15_000, 'redis up');
    const lock = await t.ctx.lock.acquire('probe', 1000);
    expect(typeof lock).toBe('object');
  });
});
