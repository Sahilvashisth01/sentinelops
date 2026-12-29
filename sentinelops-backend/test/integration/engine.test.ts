import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBlockingRedis, createRedis } from '../../src/config/redis.js';
import { DistributedLock } from '../../src/coordination/distributedLock.js';
import { JobQueue, PENDING, PROCESSING_PREFIX, WORKERS } from '../../src/scheduler/jobQueue.js';
import { MonitorScheduler } from '../../src/scheduler/monitorScheduler.js';
import { WorkerIdentity } from '../../src/worker/identity.js';
import { MonitoringWorker } from '../../src/worker/monitoringWorker.js';
import { api, createTestApp, monitorBody, registerUser, testEnv, type Session, type TestApp } from '../support/app.js';
import { TargetServer } from '../support/target.js';

const ROOT = resolve(import.meta.dirname, '../..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000, label = 'condition'): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x))}`);
    await sleep(50);
  }
}
async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

describe('monitoring engine: scheduler, Redis queue and workers', () => {
  let target: TargetServer;
  let t: TestApp;
  let s: Session;
  let env: Record<string, string>;
  const workers: MonitoringWorker[] = [];

  beforeAll(async () => {
    target = await new TargetServer().start();
    target.on('/up', { status: 200, body: '{"status":"ok"}' });
    target.on('/down', { status: 500 });
    target.on('/slow', { status: 200, body: 'ok', delayMs: 1500 });
    env = { SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}`, SENTINELOPS_ROLE: 'all' };
    t = createTestApp(env);
    s = await registerUser(t.app);
  });
  afterAll(async () => {
    for (const w of workers) await w.stop(2000);
    await t.close();
    await target.stop();
  });
  beforeEach(async () => {
    // Monitors created by other test files must not be dispatched here; start from an empty queue.
    await t.ctx.prisma.monitor.updateMany({ where: { organizationId: { not: s.orgId } }, data: { active: false } });
    const keys = await t.ctx.redis.keys('sentinel:jobs:*');
    if (keys.length) await t.ctx.redis.del(...keys);
    await t.ctx.redis.del(WORKERS);
  });

  function newWorker(cfg: Partial<TestApp['ctx']['config']['monitoring']> = {}) {
    const blocking = createBlockingRedis(t.ctx.config.redis, 'test-blocking');
    const w = new MonitoringWorker(
      t.ctx.prisma,
      new JobQueue(t.ctx.redis, blocking),
      t.modules.checkRunner,
      t.modules.detection,
      t.ctx.lock,
      new WorkerIdentity('default'),
      { ...t.ctx.config.monitoring, ...cfg },
    );
    const stop = w.stop.bind(w);
    w.stop = async (ms?: number) => {
      await stop(ms);
      blocking.disconnect();
    };
    workers.push(w);
    return w;
  }
  async function createMonitor(path: string, o: Record<string, unknown> = {}) {
    const res = await api(t.app, s).post('/api/monitors', monitorBody({ url: target.url(path), checkIntervalSeconds: 30, timeoutMs: 3000, ...o }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }
  // Slots are whole epoch seconds; each makeDue picks a distinct past second so consecutive cycles are distinct slots.
  let dueSeq = 0;
  const makeDue = (ids: string[]) => t.ctx.prisma.monitor.updateMany({ where: { id: { in: ids } }, data: { nextCheckAt: new Date(Date.now() - 10_000 * ++dueSeq) } });
  const checksOf = (id: string) => t.ctx.prisma.monitorCheck.findMany({ where: { monitorId: id }, orderBy: { startedAt: 'asc' } });

  it('schedules due monitors, executes real HTTP checks and records results', async () => {
    const up = await createMonitor('/up', { name: 'Up API' });
    const down = await createMonitor('/down', { name: 'Down API', failureThreshold: 2 });
    await makeDue([up, down]);
    const w = newWorker();
    await w.start();

    expect(await t.modules.scheduler.dispatchDue()).toBe(2);
    expect(await t.modules.scheduler.dispatchDue()).toBe(0); // next_check_at advanced: nothing due
    await until(() => t.ctx.prisma.monitorCheck.count({ where: { monitorId: { in: [up, down] } } }), (n) => n === 2, 10_000, 'two checks');

    const [c] = await checksOf(up);
    expect(c).toMatchObject({ result: 'SUCCESS', httpStatus: 200, checkKind: 'SCHEDULED', workerId: w['identity'].id, region: 'default', retryCount: 0 });
    expect(c!.executionId).toMatch(new RegExp(`^${up}:\\d+$`));
    expect(c!.responseTimeMs).toBeGreaterThanOrEqual(0);
    expect((await t.ctx.prisma.monitor.findUnique({ where: { id: up } }))!.status).toBe('UP');
    const nextAt = (await t.ctx.prisma.monitor.findUnique({ where: { id: up } }))!.nextCheckAt!;
    expect(nextAt.getTime()).toBeGreaterThan(Date.now() + 20_000);

    // Second cycle for the failing monitor reaches its threshold of 2 → DOWN.
    await makeDue([down]);
    await t.modules.scheduler.dispatchDue();
    await until(() => t.ctx.prisma.monitor.findUnique({ where: { id: down } }), (m) => m!.status === 'DOWN', 10_000, 'DOWN');
    const downChecks = await checksOf(down);
    expect(downChecks.map((x) => x.failureType)).toEqual(['HTTP_5XX', 'HTTP_5XX']);
    expect(await t.ctx.redis.llen(PROCESSING_PREFIX + w['identity'].id)).toBe(0); // every job acknowledged
    await w.stop();
  });

  it('several workers and schedulers process each due slot exactly once', async () => {
    const ids = await Promise.all(Array.from({ length: 30 }, (_, i) => createMonitor(`/up`, { name: `fleet-${i}` })));
    await makeDue(ids);
    const ws = [newWorker(), newWorker(), newWorker()];
    await Promise.all(ws.map((w) => w.start()));
    // Three schedulers race for the same due rows: SKIP LOCKED + enqueue dedup hand out each slot once.
    const schedulers = [0, 1, 2].map(() => new MonitorScheduler(t.ctx.prisma, new JobQueue(t.ctx.redis), t.ctx.lock, t.ctx.config.monitoring));
    const enqueued = await Promise.all(schedulers.map((sc) => sc.dispatchDue()));
    expect(enqueued.reduce((a, b) => a + b, 0)).toBe(30);

    await until(() => t.ctx.prisma.monitorCheck.count({ where: { monitorId: { in: ids } } }), (n) => n >= 30, 15_000, '30 checks');
    await sleep(300);
    const rows = await t.ctx.prisma.monitorCheck.findMany({ where: { monitorId: { in: ids } }, select: { executionId: true, workerId: true, monitorId: true } });
    expect(rows).toHaveLength(30);
    expect(new Set(rows.map((r) => r.monitorId)).size).toBe(30);
    expect(new Set(rows.map((r) => r.workerId)).size).toBeGreaterThanOrEqual(2); // work was actually shared
    await Promise.all(ws.map((w) => w.stop()));
  });

  it('deduplicates redelivered jobs: the duplicate runs but persists nothing', async () => {
    const id = await createMonitor('/up');
    const w = newWorker();
    const job = `${id}|${Math.floor(Date.now() / 1000)}`;
    // Simulate at-least-once redelivery (e.g. after a reaper recovery) by bypassing the enqueue dedup marker.
    expect(await t.modules.jobQueue.enqueue(job, 60)).toBe(true);
    expect(await t.modules.jobQueue.enqueue(job, 60)).toBe(false);
    const q = new JobQueue(t.ctx.redis);
    await t.ctx.redis.lpush(PENDING, job);
    const a = await q.take(w['identity'].id, 1);
    const b = await q.take(w['identity'].id, 1);
    expect([a, b]).toEqual([job, job]);
    expect(await w.process(a!)).toBe('done');
    expect(await w.process(b!)).toBe('duplicate');
    expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(1);
  });

  it('skips a slot when the same monitor is already being checked elsewhere (in-flight lock)', async () => {
    const id = await createMonitor('/slow', { maxResponseTimeMs: 5000 });
    const w1 = newWorker();
    const w2 = newWorker();
    const now = Math.floor(Date.now() / 1000);
    const [r1, r2] = await Promise.all([w1.process(`${id}|${now}`), sleep(100).then(() => w2.process(`${id}|${now + 1}`))]);
    expect([r1, r2]).toEqual(['done', 'skipped-inflight']);
    expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(1);
  });

  it('skips stale and inactive jobs and survives malformed jobs without stopping', async () => {
    const id = await createMonitor('/up');
    const w = newWorker();
    expect(await w.process(`${id}|${Math.floor(Date.now() / 1000) - 3600}`)).toBe('skipped-stale');
    await api(t.app, s).post(`/api/monitors/${id}/pause`);
    expect(await w.process(`${id}|${Math.floor(Date.now() / 1000)}`)).toBe('skipped-inactive');
    await api(t.app, s).post(`/api/monitors/${id}/resume`);

    await w.start();
    await t.ctx.redis.lpush(PENDING, 'garbage-job', `00000000-0000-4000-8000-000000000000|${Math.floor(Date.now() / 1000)}`);
    await sleep(300);
    expect(w.isRunning).toBe(true);
    await t.modules.jobQueue.enqueue(`${id}|${Math.floor(Date.now() / 1000)}`, 60);
    await until(() => t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } }), (n) => n === 1, 5000, 'check after bad jobs');
    // The malformed job stays in the processing list for inspection/recovery instead of being silently lost.
    expect(await t.ctx.redis.lrange(PROCESSING_PREFIX + w['identity'].id, 0, -1)).toContain('garbage-job');
    await w.stop();
  });

  it('caps concurrency per worker and per host', async () => {
    const ids = await Promise.all(Array.from({ length: 6 }, () => createMonitor('/slow', { maxResponseTimeMs: 5000 })));
    const w = newWorker({ maxConcurrentChecks: 4, maxConcurrentPerHost: 2 });
    await w.start();
    const now = Math.floor(Date.now() / 1000);
    for (const id of ids) await t.modules.jobQueue.enqueue(`${id}|${now}`, 60);
    let maxActive = 0;
    const before = target.hits('/slow');
    const end = Date.now() + 1200;
    while (Date.now() < end) {
      maxActive = Math.max(maxActive, w.activeChecks);
      await sleep(20);
    }
    expect(maxActive).toBeLessThanOrEqual(4);
    // All six targets share one host: at most 2 requests were in flight at once during the first 1.2 s.
    expect(target.hits('/slow') - before).toBeLessThanOrEqual(2);
    await until(() => t.ctx.prisma.monitorCheck.count({ where: { monitorId: { in: ids } } }), (n) => n === 6, 15_000, 'six slow checks');
    await w.stop();
  });

  it('drains in-flight checks on graceful shutdown and returns untouched jobs to the queue', async () => {
    const id = await createMonitor('/slow', { maxResponseTimeMs: 5000 });
    const w = newWorker({ maxConcurrentChecks: 1 });
    await w.start();
    const now = Math.floor(Date.now() / 1000);
    await t.modules.jobQueue.enqueue(`${id}|${now}`, 60);
    await until(async () => w.activeChecks, (n) => n === 1, 5000, 'check started');
    const workerId = w['identity'].id;
    expect(await t.ctx.redis.sismember(WORKERS, workerId)).toBe(1);
    await w.stop(10_000);
    expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(1); // finished, not abandoned
    expect(await t.ctx.redis.llen(PROCESSING_PREFIX + workerId)).toBe(0);
    expect(await t.ctx.redis.sismember(WORKERS, workerId)).toBe(0);
    expect(await t.ctx.redis.exists(`${WORKERS}:${workerId}`)).toBe(0);
  });

  it('recovers the in-flight jobs of a crashed worker process (kill -9) and completes them once', async () => {
    const id = await createMonitor('/slow', { maxResponseTimeMs: 5000 });
    const childEnv = { ...process.env, ...testEnv(env), SENTINELOPS_ROLE: 'worker', SERVER_PORT: String(await freePort()), LOG_LEVEL: 'warn' };
    const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr!.on('data', (d) => (stderr += d));
    try {
      const childWorker = await until(() => t.ctx.redis.smembers(WORKERS), (ws) => ws.length > 0, 20_000, 'child worker registration');
      const job = `${id}|${Math.floor(Date.now() / 1000)}`;
      await t.modules.jobQueue.enqueue(job, 60);
      await until(() => t.ctx.redis.lrange(PROCESSING_PREFIX + childWorker[0], 0, -1), (l) => l.includes(job), 10_000, 'job taken by child');
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
      expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(0); // killed mid-check

      // While the dead worker's heartbeat key is still alive the reaper leaves it alone...
      expect(await t.modules.scheduler.reapDeadWorkers()).toBe(0);
      // ...once it expires (30 s TTL; expired here to keep the test fast) the job goes back to pending.
      await t.ctx.redis.del(`${WORKERS}:${childWorker[0]}`);
      expect(await t.modules.scheduler.reapDeadWorkers()).toBe(1);
      expect(await t.ctx.redis.lrange(PENDING, 0, -1)).toContain(job);

      const w = newWorker();
      await w.start();
      await until(() => t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } }), (n) => n === 1, 10_000, 'recovered check');
      const [c] = await checksOf(id);
      expect(c!.executionId).toBe(`${id}:${job.split('|')[1]}`);
      await w.stop();
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      if (stderr.includes('fatal')) console.error(stderr);
    }
  });

  it('a worker process exits cleanly on SIGTERM and deregisters', async () => {
    const childEnv = { ...process.env, ...testEnv(env), SENTINELOPS_ROLE: 'worker', SERVER_PORT: String(await freePort()), LOG_LEVEL: 'warn' };
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: ROOT, env: childEnv, stdio: 'ignore' });
    const [workerId] = await until(() => t.ctx.redis.smembers(WORKERS), (ws) => ws.length > 0, 20_000, 'registration');
    child.kill('SIGTERM');
    const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
    expect(code).toBe(0);
    expect(await t.ctx.redis.sismember(WORKERS, workerId!)).toBe(0);
  });
});

const hasRedisServer = spawnSync('redis-server', ['--version']).status === 0;

describe.skipIf(!hasRedisServer)('Redis outage and recovery (dedicated redis-server process)', () => {
  let target: TargetServer;
  let t: TestApp;
  let s: Session;
  let port: number;
  let redisProc: ChildProcess | null = null;

  async function startRedis() {
    redisProc = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    const probe = createRedis({ host: '127.0.0.1', port, db: 0 }, 'probe');
    probe.on('error', () => {});
    await until(() => probe.ping().catch(() => 'no'), (p) => p === 'PONG', 10_000, 'redis up');
    probe.disconnect();
  }
  async function stopRedis() {
    redisProc?.kill('SIGKILL');
    await new Promise((r) => redisProc!.once('exit', r));
    redisProc = null;
  }

  beforeAll(async () => {
    target = await new TargetServer().start();
    target.on('/up', { status: 200, body: 'ok' });
    port = await freePort();
    await startRedis();
    t = createTestApp({ REDIS_HOST: '127.0.0.1', REDIS_PORT: String(port), REDIS_DB: '0', SSRF_ALLOWED_HOSTS: 'localhost', SSRF_ALLOWED_PORTS: `80,443,${target.port}`, SENTINELOPS_ROLE: 'all', RATE_LIMIT_ENABLED: 'true' });
    s = await registerUser(t.app);
    await t.ctx.prisma.monitor.updateMany({ where: { organizationId: { not: s.orgId } }, data: { active: false } });
  });
  afterAll(async () => {
    await t.close();
    if (redisProc) await stopRedis();
    await target.stop();
  });

  it('keeps the worker, scheduler and API alive while Redis is down and resumes when it returns', async () => {
    const w = t.modules.worker();
    await w.start();
    const id = (await api(t.app, s).post('/api/monitors', monitorBody({ url: target.url('/up'), checkIntervalSeconds: 30 }))).body.id as string;
    await t.ctx.prisma.monitor.update({ where: { id }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
    await t.modules.scheduler.tick();
    await until(() => t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } }), (n) => n === 1, 10_000, 'first check');

    await stopRedis();
    // Scheduler ticks are skipped (no lock) instead of throwing; due work stays in PostgreSQL.
    // (A different past second than the first cycle, so it is a new slot rather than a redelivery of the same one.)
    await t.ctx.prisma.monitor.update({ where: { id }, data: { nextCheckAt: new Date(Date.now() - 10_000) } });
    await expect(t.modules.scheduler.tick()).resolves.toBeUndefined();
    expect((await t.ctx.prisma.monitor.findUnique({ where: { id } }))!.nextCheckAt!.getTime()).toBeLessThan(Date.now());
    // The API keeps serving (rate limiting and membership cache fail open to PostgreSQL).
    expect((await api(t.app, s).get('/api/monitors')).status).toBe(200);
    await sleep(2500);
    expect(w.isRunning).toBe(true);
    const health = await t.ctx.health.check();
    expect(health.components?.redis?.status ?? health.status).toBe('DOWN');

    await startRedis();
    await sleep(500);
    await until(async () => {
      await t.modules.scheduler.tick();
      return t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } });
    }, (n) => n === 2, 15_000, 'check after Redis recovery');
    await w.stop();
  });
});
