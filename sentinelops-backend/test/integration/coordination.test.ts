import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { DistributedLock } from '../../src/coordination/distributedLock.js';
import { claimDueMonitors, executionIdFor, formatJob, insertCheckIfAbsent, parseJob, type ClaimedJob } from '../../src/db/primitives.js';
import { resetData, seed, testPrisma } from '../support/db.js';

/**
 * Redis carries coordination only (locks, queue, dedup markers); PostgreSQL owns the state. These tests check that
 * the two cooperate as the Java edition designed: Redis reduces duplicate work, the database guarantees correctness
 * even when Redis loses its data or is unavailable.
 */
const db = testPrisma(inject('databaseUrl'));
const rc = inject('redis');
let redis: Redis;

beforeAll(() => {
  redis = new Redis({ host: rc.host, port: rc.port, db: rc.db });
});
afterAll(async () => {
  await redis.quit();
  await db.$disconnect();
});
beforeEach(async () => {
  await resetData(db);
  await redis.flushdb();
});

/** Same SET NX marker the scheduler uses before pushing a job onto sentinel:jobs:pending. */
async function enqueueOnce(job: string, ttlSeconds = 120): Promise<boolean> {
  const fresh = await redis.set(`sentinel:jobs:dedup:${job}`, '1', 'EX', ttlSeconds, 'NX');
  if (fresh !== 'OK') return false;
  await redis.lpush('sentinel:jobs:pending', job);
  return true;
}

function checkFor(job: ClaimedJob, orgId: string, workerId: string) {
  const t = new Date(job.slot * 1000);
  return {
    executionId: executionIdFor(job), monitorId: job.monitorId, organizationId: orgId, startedAt: t, completedAt: t,
    durationMs: 50, responseTimeMs: 48, httpStatus: 200, responseSize: 10, result: 'SUCCESS' as const, failureType: null,
    errorMessage: null, workerId, region: 'default', retryCount: 0, checkKind: 'SCHEDULED' as const,
  };
}

describe('job identity shared by Redis and PostgreSQL', () => {
  it('uses the Java wire formats: queue job "<monitorId>|<slot>", execution id "<monitorId>:<slot>"', () => {
    const job = parseJob('44444444-4444-4444-8444-444444444444|1797600000');
    expect(job).toEqual({ monitorId: '44444444-4444-4444-8444-444444444444', slot: 1797600000 });
    expect(formatJob(job)).toBe('44444444-4444-4444-8444-444444444444|1797600000');
    expect(executionIdFor(job)).toBe('44444444-4444-4444-8444-444444444444:1797600000');
    expect(() => parseJob('garbage')).toThrow(/Malformed job/);
    expect(() => parseJob('abc|notanumber')).toThrow(/Malformed job/);
  });

  it('claimed jobs round-trip through the Redis queue unchanged', async () => {
    const { org } = await seed(db);
    await db.monitor.updateMany({ where: { organizationId: org.id }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
    const claimed = await claimDueMonitors(db, new Date(), 10);
    expect(claimed).toHaveLength(1);
    expect(await enqueueOnce(formatJob(claimed[0]!))).toBe(true);
    const popped = await redis.lmove('sentinel:jobs:pending', 'sentinel:jobs:processing:w1', 'RIGHT', 'LEFT');
    expect(parseJob(popped!)).toEqual(claimed[0]);
  });
});

describe('duplicate prevention layers', () => {
  it('Redis dedup stops a job being enqueued twice for the same slot', async () => {
    const job = '44444444-4444-4444-8444-444444444444|1797600000';
    expect(await enqueueOnce(job)).toBe(true);
    expect(await enqueueOnce(job)).toBe(false);
    expect(await redis.llen('sentinel:jobs:pending')).toBe(1);
  });

  it('PostgreSQL still records one result when Redis forgets the dedup marker and the job runs twice', async () => {
    const { org, monitor } = await seed(db);
    const job: ClaimedJob = { monitorId: monitor.id, slot: 1_797_600_000 };
    expect(await enqueueOnce(formatJob(job))).toBe(true);
    await redis.flushdb(); // Redis restart without persistence
    expect(await enqueueOnce(formatJob(job))).toBe(true); // re-enqueued: at-least-once delivery

    // Two workers execute the same slot concurrently (e.g. a requeue after a presumed-dead worker).
    const inserted = await Promise.all(['w1', 'w2', 'w3'].map((w) => insertCheckIfAbsent(db, checkFor(job, org.id, w))));
    expect(inserted.filter(Boolean)).toHaveLength(1);
    expect(await db.monitorCheck.count({ where: { monitorId: monitor.id } })).toBe(1);
  });

  it('scheduler leader lock reduces contention, SKIP LOCKED keeps claims exclusive even without it', async () => {
    const { org } = await seed(db);
    await db.monitor.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({ organizationId: org.id, name: `m${i}`, url: 'https://e.example', nextCheckAt: new Date(Date.now() - 1000) })),
    });
    const lockA = new DistributedLock(redis);
    const lockB = new DistributedLock(redis);
    const tokenA = await lockA.tryLock('scheduler', 5000);
    expect(tokenA).toBeTruthy();
    expect(await lockB.tryLock('scheduler', 5000)).toBeNull(); // B skips this tick

    // Redis outage: no instance can get the lock, so a fail-open scheduler would run everywhere at once.
    const deadRedis = new Redis({ host: rc.host, port: 1, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    deadRedis.on('error', () => {});
    expect(await new DistributedLock(deadRedis).tryLock('scheduler', 5000)).toBeNull();
    deadRedis.disconnect();
    const concurrent = await Promise.all([claimDueMonitors(db, new Date(), 50), claimDueMonitors(db, new Date(), 50), claimDueMonitors(db, new Date(), 50)]);
    const ids = concurrent.flat().map((j) => j.monitorId);
    expect(ids).toHaveLength(20); // the seeded monitor has no next_check_at yet
    expect(new Set(ids).size).toBe(20);
    await lockA.unlock('scheduler', tokenA!);
  });

  it('incident state survives a Redis flush (Redis is never the source of truth)', async () => {
    const { org, monitor } = await seed(db);
    await redis.set('sentinel:cache:monitor:' + monitor.id, JSON.stringify({ status: 'UP' }));
    await db.monitor.update({ where: { id: monitor.id }, data: { status: 'DOWN' } });
    await redis.flushdb();
    expect((await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status).toBe('DOWN');
    expect(await db.organization.count({ where: { id: org.id } })).toBe(1);
  });
});
