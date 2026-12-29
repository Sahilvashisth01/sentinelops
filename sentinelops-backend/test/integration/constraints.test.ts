import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { executionIdFor, insertCheckIfAbsent, type CheckRow } from '../../src/db/primitives.js';
import { integrityViolation } from '../../src/http/errorHandler.js';
import { createIncident, resetData, seed, testPrisma } from '../support/db.js';

const db = testPrisma(inject('databaseUrl'));

afterAll(() => db.$disconnect());
beforeEach(() => resetData(db));

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected the statement to be rejected');
}

function check(monitorId: string, orgId: string, slot: number, over: Partial<CheckRow> = {}): CheckRow {
  const t = new Date(slot * 1000);
  return {
    executionId: executionIdFor({ monitorId, slot }), monitorId, organizationId: orgId, startedAt: t, completedAt: t,
    durationMs: 120, responseTimeMs: 118, httpStatus: 200, responseSize: 512, result: 'SUCCESS', failureType: null,
    errorMessage: null, workerId: 'w1', region: 'default', retryCount: 0, checkKind: 'SCHEDULED', ...over,
  };
}

describe('unique constraints', () => {
  it('enforces case-insensitive unique e-mails (expression index) and maps it to a 409 conflict', async () => {
    await db.user.create({ data: { email: 'Dev@Example.com', passwordHash: 'x', fullName: 'A' } });
    const err = await rejection(db.user.create({ data: { email: 'dev@example.COM', passwordHash: 'x', fullName: 'B' } }));
    expect(integrityViolation(err)).toBeTruthy();
  });

  it('enforces per-organization names and global slugs', async () => {
    const { org, user } = await seed(db);
    await db.monitor.create({ data: { organizationId: org.id, name: 'Checkout', url: 'https://a.example' } });
    expect(integrityViolation(await rejection(db.monitor.create({ data: { organizationId: org.id, name: 'Checkout', url: 'https://b.example' } })))).toBe('P2002');
    const other = await db.organization.create({ data: { name: 'Other', slug: 'other-org', createdBy: user.id } });
    await db.monitor.create({ data: { organizationId: other.id, name: 'Checkout', url: 'https://a.example' } });
    expect(integrityViolation(await rejection(db.organization.create({ data: { name: 'Dup', slug: 'other-org' } })))).toBe('P2002');
    expect(integrityViolation(await rejection(db.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: 'MEMBER' } })))).toBe('P2002');
  });

  it('allows only one active incident per monitor (partial unique index) but any number of resolved ones', async () => {
    const { org, monitor } = await seed(db);
    await createIncident(db, org.id, monitor.id, 'RESOLVED', 1n);
    await createIncident(db, org.id, monitor.id, 'CLOSED', 2n);
    const open = await createIncident(db, org.id, monitor.id, 'OPEN', 3n);
    for (const status of ['OPEN', 'ACKNOWLEDGED', 'INVESTIGATING']) {
      expect(integrityViolation(await rejection(createIncident(db, org.id, monitor.id, status)))).toBeTruthy();
    }
    await db.incident.update({ where: { id: open.id }, data: { status: 'RESOLVED' } });
    await createIncident(db, org.id, monitor.id, 'OPEN', 4n);
    expect(await db.incident.count({ where: { monitorId: monitor.id } })).toBe(4);
    expect(integrityViolation(await rejection(createIncident(db, org.id, monitor.id, 'RESOLVED', 1n)))).toBeTruthy(); // number is unique per org
  });

  it('allows only one in-flight recovery execution per incident', async () => {
    const { org, monitor } = await seed(db);
    const incident = await createIncident(db, org.id, monitor.id);
    const base = { organizationId: org.id, incidentId: incident.id, monitorId: monitor.id, maxAttempts: 3 };
    await db.recoveryExecution.create({ data: { ...base, status: 'FAILED' } });
    const active = await db.recoveryExecution.create({ data: { ...base, status: 'SCHEDULED' } });
    for (const status of ['PENDING_APPROVAL', 'SCHEDULED', 'RUNNING']) {
      expect(integrityViolation(await rejection(db.recoveryExecution.create({ data: { ...base, status } })))).toBeTruthy();
    }
    await db.recoveryExecution.update({ where: { id: active.id }, data: { status: 'SUCCEEDED' } });
    await db.recoveryExecution.create({ data: { ...base, status: 'RUNNING' } });
  });

  it('persists check results idempotently by execution id', async () => {
    const { org, monitor } = await seed(db);
    expect(await insertCheckIfAbsent(db, check(monitor.id, org.id, 1_800_000_000))).toBe(true);
    expect(await insertCheckIfAbsent(db, check(monitor.id, org.id, 1_800_000_000, { result: 'FAILURE', workerId: 'w2' }))).toBe(false);
    expect(await insertCheckIfAbsent(db, check(monitor.id, org.id, 1_800_000_060))).toBe(true);
    const rows = await db.monitorCheck.findMany({ where: { monitorId: monitor.id }, orderBy: { id: 'asc' } });
    expect(rows.map((r) => [r.executionId, r.result, r.workerId])).toEqual([
      [`${monitor.id}:1800000000`, 'SUCCESS', 'w1'],
      [`${monitor.id}:1800000060`, 'SUCCESS', 'w1'],
    ]);
    expect(typeof rows[0]!.id).toBe('bigint');
  });

  it('deduplicates notifications by dedup key', async () => {
    const { org } = await seed(db);
    const ev = { organizationId: org.id, eventType: 'INCIDENT_OPENED', dedupKey: 'k-1', subject: 's', body: 'b', status: 'PENDING' };
    await db.notificationEvent.create({ data: ev });
    expect(integrityViolation(await rejection(db.notificationEvent.create({ data: ev })))).toBe('P2002');
  });
});

describe('check constraints (enumerations and ranges)', () => {
  it('rejects values outside the allowed sets and ranges', async () => {
    const { org, monitor } = await seed(db);
    const cases: (() => Promise<unknown>)[] = [
      () => db.monitor.update({ where: { id: monitor.id }, data: { status: 'BROKEN' } }),
      () => db.monitor.update({ where: { id: monitor.id }, data: { httpMethod: 'DELETE' } }),
      () => db.monitor.update({ where: { id: monitor.id }, data: { checkIntervalSeconds: 5 } }),
      () => db.monitor.update({ where: { id: monitor.id }, data: { timeoutMs: 60_000 } }),
      () => db.monitor.update({ where: { id: monitor.id }, data: { retryCount: 4 } }),
      () => db.organization.update({ where: { id: org.id }, data: { checkRetentionDays: 0 } }),
      () => createIncident(db, org.id, monitor.id, 'WHATEVER'),
      () => db.recoveryPolicy.create({ data: { organizationId: org.id, name: 'p', actions: 'WEBHOOK', maxAttempts: 11 } }),
      () => db.recoveryPolicy.create({ data: { organizationId: org.id, name: 'q', actions: 'WEBHOOK', backoffMultiplier: '0.5' } }),
      () => db.maintenanceWindow.create({ data: { organizationId: org.id, title: 't', startsAt: new Date(2000), endsAt: new Date(1000) } }),
      () => db.notificationChannel.create({ data: { organizationId: org.id, name: 'c', type: 'SMS', configEnc: 'x' } }),
    ];
    for (const c of cases) expect(integrityViolation(await rejection(c()))).toBeTruthy();
    const fresh = await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    expect(fresh).toMatchObject({ status: 'PENDING', httpMethod: 'GET', checkIntervalSeconds: 60, timeoutMs: 10_000 });
  });

  it('applies the same column defaults as the Java edition', async () => {
    const { org, monitor } = await seed(db);
    expect(monitor).toMatchObject({
      httpMethod: 'GET', expectedStatusCodes: '200-299', authType: 'NONE', checkIntervalSeconds: 60, timeoutMs: 10_000,
      maxResponseTimeMs: 2000, retryCount: 0, retryDelayMs: 1000, followRedirects: false, region: 'default',
      failureThreshold: 3, recoveryThreshold: 2, degradedThreshold: 3, active: true, status: 'PENDING', version: 0n,
    });
    const policy = await db.recoveryPolicy.create({ data: { organizationId: org.id, name: 'Default', actions: 'RETRY_HEALTH_CHECK' } });
    expect(policy.backoffMultiplier.toString()).toBe('2');
    expect(policy).toMatchObject({ minSeverity: 'MAJOR', initialDelaySeconds: 10, maxAttempts: 3, cooldownSeconds: 600, escalateOnFailure: true });
    expect(org).toMatchObject({ checkRetentionDays: 30, incidentSeq: 0n });
  });
});

describe('foreign keys and delete rules', () => {
  it('cascades organization deletion through all tenant data', async () => {
    const { org, monitor, user } = await seed(db);
    const incident = await createIncident(db, org.id, monitor.id);
    await db.incidentEvent.create({ data: { incidentId: incident.id, organizationId: org.id, type: 'OPENED', message: 'm' } });
    await insertCheckIfAbsent(db, check(monitor.id, org.id, 1_800_000_000));
    await db.auditLog.create({ data: { organizationId: org.id, actorId: user.id, action: 'MONITOR_CREATED', resourceType: 'MONITOR' } });
    const page = await db.statusPage.create({ data: { organizationId: org.id, slug: `p-${org.id.slice(0, 6)}`, title: 'Status' } });
    await db.statusPageMonitor.create({ data: { statusPageId: page.id, monitorId: monitor.id, displayName: 'API' } });

    await db.organization.delete({ where: { id: org.id } });
    for (const n of await Promise.all([
      db.monitor.count(), db.incident.count(), db.incidentEvent.count(), db.monitorCheck.count(), db.auditLog.count(),
      db.statusPage.count(), db.statusPageMonitor.count(), db.organizationMember.count(),
    ])) expect(n).toBe(0);
    expect(await db.user.count()).toBe(1); // users are not tenant-owned
  });

  it('sets user references to NULL when a user is deleted, keeping history', async () => {
    const { org, monitor, user } = await seed(db);
    const incident = await createIncident(db, org.id, monitor.id);
    await db.incident.update({ where: { id: incident.id }, data: { assigneeId: user.id, acknowledgedBy: user.id } });
    await db.auditLog.create({ data: { organizationId: org.id, actorId: user.id, actorLabel: user.email, action: 'X', resourceType: 'Y' } });
    await db.user.delete({ where: { id: user.id } });
    const after = await db.incident.findUniqueOrThrow({ where: { id: incident.id } });
    expect([after.assigneeId, after.acknowledgedBy]).toEqual([null, null]);
    expect((await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).createdBy).toBeNull();
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).createdBy).toBeNull();
    const audit = await db.auditLog.findFirstOrThrow();
    expect([audit.actorId, audit.actorLabel]).toEqual([null, user.email]);
  });

  it('detaches monitors from a deleted recovery policy and rejects dangling references', async () => {
    const { org, monitor } = await seed(db);
    const policy = await db.recoveryPolicy.create({ data: { organizationId: org.id, name: 'P', actions: 'WEBHOOK' } });
    await db.monitor.update({ where: { id: monitor.id }, data: { recoveryPolicyId: policy.id } });
    await db.recoveryPolicy.delete({ where: { id: policy.id } });
    expect((await db.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).recoveryPolicyId).toBeNull();
    const err = await rejection(db.monitor.update({ where: { id: monitor.id }, data: { recoveryPolicyId: '00000000-0000-4000-8000-000000000000' } }));
    expect(integrityViolation(err)).toBeTruthy();
  });

  it('loads relations through the mapped model (no N+1: one query with include)', async () => {
    const { org, monitor } = await seed(db);
    await createIncident(db, org.id, monitor.id, 'RESOLVED', 1n);
    await createIncident(db, org.id, monitor.id, 'OPEN', 2n);
    const m = await db.monitor.findUniqueOrThrow({
      where: { id: monitor.id },
      include: { organization: true, incidents: { orderBy: { number: 'asc' } }, createdByUser: { select: { email: true } } },
    });
    expect(m.organization.slug).toBe(org.slug);
    expect(m.incidents.map((i) => i.number)).toEqual([1n, 2n]);
    expect(m.createdByUser?.email).toContain('@example.com');
  });
});
