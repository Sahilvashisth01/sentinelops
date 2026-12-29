import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { claimDueMonitors, lockMonitor, nextIncidentNumber } from '../../src/db/primitives.js';
import { createIncident, resetData, seed, testPrisma } from '../support/db.js';

const url = inject('databaseUrl');
const db = testPrisma(url);
const db2 = testPrisma(url); // independent pool = a second process / worker

afterAll(async () => {
  await Promise.all([db.$disconnect(), db2.$disconnect()]);
});
beforeEach(() => resetData(db));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('transactions', () => {
  it('rolls back every write of an interactive transaction when it throws', async () => {
    const { org, monitor } = await seed(db);
    await expect(db.$transaction(async (tx) => {
      const num = await nextIncidentNumber(tx, org.id);
      await createIncident(tx as typeof db, org.id, monitor.id, 'OPEN', num);
      await tx.monitor.update({ where: { id: monitor.id }, data: { status: 'DOWN', consecutiveFailures: 3 } });
      throw new Error('alerting failed mid-way');
    })).rejects.toThrow('alerting failed mid-way');
    expect(await db.incident.count()).toBe(0);
    const m = await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    expect([m.status, m.consecutiveFailures]).toEqual(['PENDING', 0]);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).incidentSeq).toBe(0n);
  });

  it('rolls back when a database constraint fails inside the transaction', async () => {
    const { org, monitor } = await seed(db);
    await createIncident(db, org.id, monitor.id, 'OPEN', 1n);
    await expect(db.$transaction(async (tx) => {
      await tx.monitor.update({ where: { id: monitor.id }, data: { status: 'DOWN' } });
      await createIncident(tx as typeof db, org.id, monitor.id, 'OPEN', 2n); // violates ux_incidents_active_monitor
    })).rejects.toThrow();
    expect((await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status).toBe('PENDING');
  });

  it('commits batched (array) transactions atomically', async () => {
    const { org, monitor } = await seed(db);
    await expect(db.$transaction([
      db.monitor.update({ where: { id: monitor.id }, data: { active: false, status: 'PAUSED' } }),
      db.auditLog.create({ data: { organizationId: org.id, action: 'MONITOR_PAUSED', resourceType: 'MONITOR' } }),
      db.organization.update({ where: { id: org.id }, data: { checkRetentionDays: 9999 } }), // CHECK violation
    ])).rejects.toThrow();
    expect((await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).active).toBe(true);
    expect(await db.auditLog.count()).toBe(0);
  });

  it('allocates unique, gap-free incident numbers under concurrency', async () => {
    const { org } = await seed(db);
    const numbers = await Promise.all(
      Array.from({ length: 30 }, (_, i) => (i % 2 ? db : db2).$transaction((tx) => nextIncidentNumber(tx, org.id))),
    );
    expect(numbers.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });

  it('creates exactly one incident when many workers detect the same failure concurrently', async () => {
    const { org, monitor } = await seed(db);
    const attempt = (client: typeof db) => client.$transaction(async (tx) => {
      const n = await nextIncidentNumber(tx, org.id);
      return createIncident(tx as typeof db, org.id, monitor.id, 'OPEN', n);
    });
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => attempt(i % 2 ? db : db2)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.incident.count({ where: { monitorId: monitor.id } })).toBe(1);
    // Losers rolled back their number allocation as well.
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).incidentSeq).toBe(1n);
  });

  it('serialises detection per monitor with a row lock (second worker waits for the first)', async () => {
    const { monitor } = await seed(db);
    const events: string[] = [];
    const first = db.$transaction(async (tx) => {
      await lockMonitor(tx, monitor.id);
      events.push('A locked');
      await sleep(300);
      await tx.monitor.update({ where: { id: monitor.id }, data: { consecutiveFailures: { increment: 1 } } });
      events.push('A commit');
    });
    await sleep(50);
    const second = db2.$transaction(async (tx) => {
      await lockMonitor(tx, monitor.id);
      events.push('B locked');
      const m = await tx.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
      await tx.monitor.update({ where: { id: monitor.id }, data: { consecutiveFailures: m.consecutiveFailures + 1 } });
    });
    await Promise.all([first, second]);
    expect(events).toEqual(['A locked', 'A commit', 'B locked']);
    expect((await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures).toBe(2); // no lost update
  });

  it('reports a missing monitor from lockMonitor', async () => {
    expect(await db.$transaction((tx) => lockMonitor(tx, '00000000-0000-4000-8000-000000000000'))).toBe(false);
  });
});

describe('scheduler claim (FOR UPDATE SKIP LOCKED)', () => {
  async function dueMonitors(n: number) {
    const { org } = await seed(db);
    const due = new Date(Date.now() - 5_000);
    await db.monitor.createMany({
      data: Array.from({ length: n }, (_, i) => ({
        organizationId: org.id, name: `m${i}`, url: 'https://example.com', checkIntervalSeconds: 30, nextCheckAt: due,
      })),
    });
    await db.monitor.create({ data: { organizationId: org.id, name: 'paused', url: 'https://example.com', active: false, nextCheckAt: due } });
    await db.monitor.create({ data: { organizationId: org.id, name: 'future', url: 'https://example.com', nextCheckAt: new Date(Date.now() + 60_000) } });
    return due;
  }

  it('claims each due monitor exactly once across concurrent schedulers and advances next_check_at', async () => {
    const due = await dueMonitors(40);
    const now = new Date();
    const batches = await Promise.all(Array.from({ length: 6 }, (_, i) => claimDueMonitors(i % 2 ? db : db2, now, 15)));
    const all = batches.flat();
    expect(all).toHaveLength(40);
    expect(new Set(all.map((j) => j.monitorId)).size).toBe(40);
    expect(new Set(all.map((j) => j.slot))).toEqual(new Set([Math.floor(due.getTime() / 1000)]));
    // A second pass finds nothing due: claims are durable.
    expect(await claimDueMonitors(db, now, 100)).toEqual([]);
    const next = await db.monitor.findFirstOrThrow({ where: { name: 'm0' } });
    expect(next.nextCheckAt!.getTime()).toBeGreaterThan(now.getTime());
  });

  it('a claim rolled back with its transaction becomes claimable again (no lost jobs)', async () => {
    await dueMonitors(3);
    await expect(db.$transaction(async (tx) => {
      expect(await claimDueMonitors(tx, new Date(), 10)).toHaveLength(3);
      throw new Error('enqueue to Redis failed');
    })).rejects.toThrow();
    expect(await claimDueMonitors(db, new Date(), 10)).toHaveLength(3);
  });

  it('skips rows locked by an in-flight claim instead of blocking', async () => {
    await dueMonitors(4);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow = db.$transaction(async (tx) => {
      const mine = await claimDueMonitors(tx, new Date(), 2);
      await held;
      return mine;
    }, { timeout: 10_000 });
    await sleep(100);
    const t0 = Date.now();
    const other = await claimDueMonitors(db2, new Date(), 10);
    expect(Date.now() - t0).toBeLessThan(1000);
    release();
    const mine = await slow;
    expect(other).toHaveLength(2);
    expect(new Set([...mine, ...other].map((j) => j.monitorId)).size).toBe(4);
  });
});
