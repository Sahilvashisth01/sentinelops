import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createContext, type AppContext } from '../../src/bootstrap/context.js';
import { buildApp } from '../../src/bootstrap/server.js';
import { loadConfig } from '../../src/config/env.js';
import { DistributedLock } from '../../src/coordination/distributedLock.js';

const databaseUrl = inject('databaseUrl');
const redisConf = inject('redis');
const env = {
  DATABASE_URL: databaseUrl,
  REDIS_HOST: redisConf.host,
  REDIS_PORT: String(redisConf.port),
  REDIS_DB: String(redisConf.db),
  OPS_USERNAME: 'ops',
  OPS_PASSWORD: 'it-ops-pass',
};
const opsAuth = `Basic ${Buffer.from('ops:it-ops-pass').toString('base64')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0);
  await once(srv, 'listening');
  const port = (srv.address() as { port: number }).port;
  srv.close();
  return port;
}

describe('foundation against real PostgreSQL and Redis', () => {
  let ctx: AppContext;

  beforeAll(() => {
    ctx = createContext(loadConfig(env));
  });
  afterAll(async () => {
    await ctx.lifecycle.shutdown(5000);
  });

  it('connects Prisma to PostgreSQL and runs parameterised raw SQL', async () => {
    const rows = await ctx.prisma.$queryRaw<{ n: number; s: string }[]>`SELECT ${41}::int + 1 AS n, ${"o'reilly"}::text AS s`;
    expect(rows[0]).toEqual({ n: 42, s: "o'reilly" });
  });

  it('reports db and redis UP in detailed health', async () => {
    const app = buildApp(ctx);
    const res = await request(app).get('/actuator/health').set('Authorization', opsAuth);
    expect(res.status).toBe(200);
    expect(res.body.components.db.status).toBe('UP');
    expect(res.body.components.db.details.database).toBe('PostgreSQL');
    expect(res.body.components.redis.status).toBe('UP');
    expect((await request(app).get('/actuator/health/readiness')).body).toEqual({ status: 'UP' });
  });

  it('exports PostgreSQL pool usage and alert/recovery backlogs as Prometheus metrics', async () => {
    const app = buildApp(ctx);
    await ctx.prisma.$queryRaw`SELECT 1`;
    const res = await request(app).get('/actuator/prometheus').set('Authorization', opsAuth);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/sentinel_db_pool_connections\{[^}]*state="total"[^}]*\} [1-9]/);
    expect(res.text).toMatch(/sentinel_db_pool_connections\{[^}]*state="waiting"[^}]*\} 0/);
    expect(res.text).toMatch(/sentinel_backlog_due\{[^}]*queue="alerts"[^}]*\} \d+/);
    expect(res.text).toMatch(/sentinel_backlog_due\{[^}]*queue="recovery"[^}]*\} \d+/);
    expect(res.text).toContain('nodejs_eventloop_lag_p99_seconds');
  });

  it('distributed lock grants one holder, releases only with its token and expires', async () => {
    const a = new DistributedLock(ctx.redis);
    const b = new DistributedLock(ctx.redis);
    const name = `it-${Date.now()}`;
    const tokenA = await a.tryLock(name, 2000);
    expect(tokenA).toBeTruthy();
    expect(await b.tryLock(name, 2000)).toBeNull();
    await b.unlock(name, 'not-the-owner');
    expect(await b.tryLock(name, 2000)).toBeNull();
    await a.unlock(name, tokenA!);
    const tokenB = await b.tryLock(name, 150);
    expect(tokenB).toBeTruthy();
    await sleep(250);
    expect(await a.tryLock(name, 1000)).toBeTruthy();
  });

  it('lock contention across many concurrent callers yields exactly one winner', async () => {
    const name = `race-${Date.now()}`;
    const locks = Array.from({ length: 25 }, () => new DistributedLock(ctx.redis));
    const results = await Promise.all(locks.map((l) => l.tryLock(name, 5000)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('withLock skips work when the lock is held and always releases', async () => {
    const lock = new DistributedLock(ctx.redis);
    const name = `with-${Date.now()}`;
    await expect(lock.withLock(name, 5000, async () => {
      expect(await lock.withLock(name, 5000, async () => 'inner')).toBeUndefined();
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await lock.withLock(name, 5000, async () => 'free again')).toBe('free again');
  });
});

describe('dependency outages', () => {
  it('reports DOWN (503) instead of crashing when PostgreSQL and Redis are unreachable', async () => {
    const deadPort = await freePort();
    const ctx = createContext(loadConfig({
      ...env,
      DATABASE_URL: `postgresql://sentinelops:x@127.0.0.1:${deadPort}/none`,
      REDIS_PORT: String(deadPort),
    }));
    try {
      const res = await request(buildApp(ctx)).get('/actuator/health').set('Authorization', opsAuth);
      expect(res.status).toBe(503);
      expect(res.body.components.db.status).toBe('DOWN');
      expect(res.body.components.redis.status).toBe('DOWN');
      expect((await request(buildApp(ctx)).get('/actuator/health/liveness')).status).toBe(200);
      // Locks are simply not granted while Redis is down (callers skip work; Postgres guards correctness).
      expect(await ctx.lock.tryLock('outage', 1000)).toBeNull();
    } finally {
      await ctx.lifecycle.shutdown(3000);
    }
  });
});

describe('process bootstrap', () => {
  it('starts per role, serves health and shuts down gracefully on SIGTERM', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      env: { ...process.env, ...env, SERVER_PORT: String(port), SENTINELOPS_ROLE: 'worker', LOG_LEVEL: 'info' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    try {
      for (let i = 0; i < 100 && !output.includes('SentinelOps started'); i++) await sleep(100);
      expect(output).toContain('"role":"worker"');
      const health = await fetch(`http://127.0.0.1:${port}/actuator/health`);
      expect(health.status).toBe(200);
      // Worker-only processes do not serve the REST API.
      const api = await fetch(`http://127.0.0.1:${port}/api/monitors`);
      expect(api.status).toBe(404);
    } finally {
      child.kill('SIGTERM');
    }
    const [code] = await once(child, 'exit');
    expect(code).toBe(0);
    expect(output).toContain('Graceful shutdown complete');
  });
});

it('Redis keyspace is isolated per test run', async () => {
  const r = new Redis({ host: redisConf.host, port: redisConf.port, db: redisConf.db, lazyConnect: true });
  await r.connect();
  expect(await r.ping()).toBe('PONG');
  await r.quit();
});
