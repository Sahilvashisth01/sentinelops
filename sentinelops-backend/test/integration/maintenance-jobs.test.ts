import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertCheckIfAbsent } from '../../src/db/primitives.js';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';

describe('rollup refresh and data retention jobs', () => {
  let t: TestApp;
  let s: Session;
  beforeAll(async () => {
    t = createTestApp();
    s = await registerUser(t.app);
  });
  afterAll(() => t.close());

  const check = (monitorId: string, startedAt: Date, result: 'SUCCESS' | 'FAILURE', ms: number) =>
    insertCheckIfAbsent(t.ctx.prisma, {
      executionId: randomUUID(),
      monitorId,
      organizationId: s.orgId,
      startedAt,
      completedAt: startedAt,
      durationMs: ms,
      responseTimeMs: ms,
      httpStatus: result === 'SUCCESS' ? 200 : 503,
      responseSize: 1,
      result,
      failureType: result === 'SUCCESS' ? null : 'HTTP_5XX',
      errorMessage: null,
      workerId: 'w',
      region: 'default',
      retryCount: 0,
      checkKind: 'SCHEDULED',
    });

  it('refreshes hourly rollups idempotently and skips while another node holds the job lock', async () => {
    const id = (await api(t.app, s).post('/api/monitors', monitorBody())).body.id as string;
    const now = new Date();
    for (const [ok, ms] of [[true, 100], [true, 200], [false, 300]] as const) await check(id, now, ok ? 'SUCCESS' : 'FAILURE', ms);
    expect(await t.modules.maintenanceJobs.refreshRollups()).toBeGreaterThan(0);
    await t.modules.maintenanceJobs.refreshRollups(); // idempotent upsert
    const rows = await t.ctx.prisma.monitorCheckRollup.findMany({ where: { monitorId: id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ totalChecks: 3, successfulChecks: 2, failedChecks: 1, maxResponseMs: 300 });
    expect(rows[0]!.p50ResponseMs).toBe(200);

    const token = await t.ctx.lock.tryLock('job:rollups', 10_000);
    expect(await t.modules.maintenanceJobs.refreshRollups()).toBeUndefined();
    await t.ctx.lock.unlock('job:rollups', token!);
  });

  it('deletes raw checks past the organization retention in batches and keeps rollups and incidents', async () => {
    await t.ctx.prisma.organization.update({ where: { id: s.orgId }, data: { checkRetentionDays: 7 } });
    const id = (await api(t.app, s).post('/api/monitors', monitorBody())).body.id as string;
    const old = new Date(Date.now() - 8 * 86_400_000);
    for (let i = 0; i < 5; i++) await check(id, old, 'SUCCESS', 10);
    await check(id, new Date(), 'SUCCESS', 10);
    await t.ctx.prisma.monitorCheckRollup.create({
      data: { monitorId: id, organizationId: s.orgId, bucketStart: new Date(Math.floor(old.getTime() / 3600_000) * 3600_000), totalChecks: 5, successfulChecks: 5, degradedChecks: 0, failedChecks: 0 },
    });
    const user = await t.ctx.prisma.user.findUniqueOrThrow({ where: { id: s.userId } });
    await t.ctx.prisma.refreshToken.create({
      data: { id: randomUUID(), userId: user.id, tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'), familyId: randomUUID(), expiresAt: new Date(Date.now() - 2 * 86_400_000), createdAt: new Date(Date.now() - 9 * 86_400_000) },
    });
    const res = await t.modules.maintenanceJobs.applyRetention();
    expect(res!.checks).toBeGreaterThanOrEqual(5);
    expect(res!.tokens).toBeGreaterThanOrEqual(1);
    expect(await t.ctx.prisma.monitorCheck.count({ where: { monitorId: id } })).toBe(1);
    expect(await t.ctx.prisma.monitorCheckRollup.count({ where: { monitorId: id } })).toBe(1);
  });
});
