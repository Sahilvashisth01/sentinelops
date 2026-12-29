import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, monitorBody, registerUser, type Session, type TestApp } from '../support/app.js';
import { Seeder } from '../support/seed.js';
import { expectPage, expectShape } from '../support/shapes.js';

let policySeq = 0;
const POLICY = {
  name: 'Restart via webhook',
  actions: ['RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM'],
  maxAttempts: 3,
  backoffBaseSeconds: 10,
  backoffMultiplier: 2,
  maxBackoffSeconds: 300,
  actionTimeoutSeconds: 10,
  verificationChecks: 2,
  webhookUrl: 'https://ops.example.com/restart',
  webhookSecret: 'whsec-TOP-SECRET',
  requiresApproval: true,
};

describe('incident and recovery REST API', () => {
  let t: TestApp;
  let admin: Session;
  let member: Session;
  let viewer: Session;
  let seed: Seeder;
  let monitorId: string;
  beforeAll(async () => {
    t = createTestApp();
    seed = new Seeder(t.ctx.prisma);
    admin = await registerUser(t.app);
    const m = await registerUser(t.app);
    const v = await registerUser(t.app);
    await api(t.app, admin).post(`/api/organizations/${admin.orgId}/members`, { email: m.email, role: 'MEMBER' });
    await api(t.app, admin).post(`/api/organizations/${admin.orgId}/members`, { email: v.email, role: 'VIEWER' });
    member = { ...m, orgId: admin.orgId };
    viewer = { ...v, orgId: admin.orgId };
    monitorId = (await api(t.app, admin).post('/api/monitors', monitorBody({ name: 'Payments' }))).body.id;
  });
  afterAll(() => t.close());
  const as = (s: Session) => api(t.app, s);
  /** Only one active incident per monitor is allowed (partial unique index), so each scenario gets its own monitor. */
  const freshMonitor = async () => (await api(t.app, admin).post('/api/monitors', monitorBody())).body.id as string;

  it('lists, filters and searches incidents', async () => {
    const open = await seed.incident(admin.orgId, await freshMonitor(), { severity: 'CRITICAL', title: 'Payments down hard' });
    const resolved = await seed.incident(admin.orgId, monitorId, { status: 'RESOLVED', severity: 'WARNING', title: 'Payments slow', detectedAt: new Date(Date.now() - 3 * 3600_000), resolvedAt: new Date(Date.now() - 2 * 3600_000) });

    const all = await as(viewer).get('/api/incidents?state=all');
    expectPage(all.body, 'IncidentSummary');
    expect(all.body.content.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([open, resolved]));
    const row = all.body.content.find((i: { id: string }) => i.id === resolved);
    expect(row.monitorName).toBe('Payments');
    expect(row.durationSeconds).toBe(3600);

    const active = (await as(viewer).get('/api/incidents?state=active')).body.content.map((i: { id: string }) => i.id);
    expect(active).toContain(open);
    expect(active).not.toContain(resolved);
    expect((await as(viewer).get('/api/incidents?state=resolved')).body.content.map((i: { id: string }) => i.id)).toContain(resolved);
    expect((await as(viewer).get('/api/incidents?state=all&severity=WARNING')).body.content.every((i: { severity: string }) => i.severity === 'WARNING')).toBe(true);
    expect((await as(viewer).get('/api/incidents?state=all&q=hard')).body.content.map((i: { id: string }) => i.id)).toEqual([open]);
    const from = new Date(Date.now() - 3600_000).toISOString();
    expect((await as(viewer).get(`/api/incidents?state=all&from=${from}`)).body.content.map((i: { id: string }) => i.id)).not.toContain(resolved);
    expect((await as(viewer).get('/api/incidents?state=bogus')).status).toBe(400);
    expect((await as(viewer).get('/api/incidents?severity=HUGE')).status).toBe(400);
    for (const sort of ['firstDetectedAt,asc', 'severity,desc', 'status,asc', 'number,desc', 'resolvedAt,desc']) {
      expect((await as(viewer).get(`/api/incidents?state=all&sort=${sort}`)).status, sort).toBe(200);
    }
    const byMonitor = await as(viewer).get(`/api/incidents/by-monitor/${monitorId}`);
    expectPage(byMonitor.body, 'IncidentSummary');
    expect(byMonitor.body.content.map((i: { id: string }) => i.id)).toContain(resolved);
  });

  it('runs the incident lifecycle with timeline and audit', async () => {
    const id = await seed.incident(admin.orgId, await freshMonitor());
    expect((await as(viewer).post(`/api/incidents/${id}/acknowledge`)).status).toBe(403);

    const ack = await as(member).post(`/api/incidents/${id}/acknowledge`);
    expect(ack.status).toBe(200);
    expectShape(ack.body, 'IncidentDetail');
    expectShape(ack.body.incident, 'IncidentSummary');
    expect(ack.body.incident.status).toBe('ACKNOWLEDGED');
    expect(ack.body.acknowledgedByName).toBeTruthy();

    const assigned = await as(member).post(`/api/incidents/${id}/assign`, { assigneeId: admin.userId });
    expect(assigned.body.incident.assigneeId).toBe(admin.userId);
    expect(assigned.body.incident.assigneeName).toBeTruthy();
    const outsider = await registerUser(t.app);
    const badAssign = await as(member).post(`/api/incidents/${id}/assign`, { assigneeId: outsider.userId });
    expect(badAssign.status).toBe(400);
    expect(badAssign.body.message).toBe('Assignee must be a member of the organization');
    expect((await as(member).post(`/api/incidents/${id}/assign`, {})).body.incident.assigneeId ?? null).toBeNull();

    const commented = await as(member).post(`/api/incidents/${id}/comments`, { message: '  Rolled back deploy 42  ' });
    expect(commented.body.timeline.some((e: { type: string; message: string }) => e.type === 'COMMENT' && e.message === 'Rolled back deploy 42')).toBe(true);
    expect((await as(member).post(`/api/incidents/${id}/comments`, { message: ' ' })).status).toBe(400);

    expect((await as(member).post(`/api/incidents/${id}/status`, { status: 'INVESTIGATING', note: 'looking' })).body.incident.status).toBe('INVESTIGATING');
    expect((await as(member).post(`/api/incidents/${id}/status`, { status: 'CLOSED' })).body.message).toBe('Only resolved incidents can be closed');
    expect((await as(member).post(`/api/incidents/${id}/status`, { status: 'OPEN' })).status).toBe(400);

    const resolved = await as(member).post(`/api/incidents/${id}/status`, { status: 'RESOLVED', note: 'fixed' });
    expect(resolved.body.incident.status).toBe('RESOLVED');
    expect(resolved.body.incident.resolvedAt).toBeTruthy();
    expect(resolved.body.resolutionNote).toContain('fixed');
    expect((await as(member).post(`/api/incidents/${id}/acknowledge`)).body.message).toBe('Only active incidents can be acknowledged');
    expect((await as(member).post(`/api/incidents/${id}/status`, { status: 'INVESTIGATING' })).status).toBe(400);
    expect((await as(member).post(`/api/incidents/${id}/status`, { status: 'CLOSED' })).body.incident.status).toBe('CLOSED');

    const detail = await as(viewer).get(`/api/incidents/${id}`);
    const types = detail.body.timeline.map((e: { type: string }) => e.type);
    expect(types).toEqual(expect.arrayContaining(['ACKNOWLEDGED', 'ASSIGNED', 'COMMENT', 'STATUS_CHANGED', 'RESOLVED', 'CLOSED']));
    for (const e of detail.body.timeline) expectShape(e, 'TimelineEntry');

    const audit = (await as(admin).get('/api/audit-logs?size=100')).body.content.filter((x: { resourceId: string }) => x.resourceId === id).map((x: { action: string }) => x.action);
    expect(audit).toEqual(expect.arrayContaining(['INCIDENT_ACKNOWLEDGED', 'INCIDENT_ASSIGNED', 'INCIDENT_COMMENTED', 'INCIDENT_STATUS_CHANGED']));
  });

  it('serializes concurrent acknowledgements on the incident row', async () => {
    const id = await seed.incident(admin.orgId, await freshMonitor());
    const results = await Promise.all(Array.from({ length: 8 }, () => as(member).post(`/api/incidents/${id}/acknowledge`)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const events = await t.ctx.prisma.incidentEvent.count({ where: { incidentId: id, type: 'ACKNOWLEDGED' } });
    expect(events).toBe(8); // every call is recorded…
    const row = await t.ctx.prisma.incident.findUnique({ where: { id } });
    expect(row!.status).toBe('ACKNOWLEDGED'); // …but the state change is applied exactly once
    expect(row!.acknowledgedBy).toBe(member.userId);
  });

  it('exports incidents as CSV with formula-injection protection', async () => {
    await seed.incident(admin.orgId, await freshMonitor(), { title: '=HYPERLINK("http://evil")' });
    const csv = await as(viewer).get('/api/incidents/export?state=all');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toBe('attachment; filename="incidents.csv"');
    const lines = csv.text.trim().split('\n');
    expect(lines[0]).toMatch(/^number,/);
    expect(csv.text).toContain("'=HYPERLINK");
    expect(csv.text).not.toMatch(/(^|,)"?=HYPERLINK/m);
  });

  it('manages recovery policies without exposing webhook secrets', async () => {
    const created = await as(admin).post('/api/recovery/policies', POLICY);
    expect(created.status).toBe(201);
    expectShape(created.body, 'RecoveryPolicy');
    expect(created.body).toMatchObject({ webhookSecretConfigured: true, requiresApproval: true, backoffMultiplier: 2, monitorCount: 0 });
    expect(JSON.stringify(created.body)).not.toContain('whsec-TOP-SECRET');
    const id = created.body.id;

    const updated = await as(admin).put(`/api/recovery/policies/${id}`, { ...POLICY, name: 'Renamed', webhookSecret: null, backoffMultiplier: 1.5 });
    expect(updated.body).toMatchObject({ name: 'Renamed', webhookSecretConfigured: true, backoffMultiplier: 1.5 });

    // Attaching the policy to a monitor is reflected in monitorCount.
    const attach = await as(admin).put(`/api/monitors/${monitorId}`, monitorBody({ name: 'Payments', recoveryPolicyId: id }));
    expect(attach.status, JSON.stringify(attach.body)).toBe(200);
    // Like Java, only the list view computes monitorCount (single-policy reads report 0).
    const list = await as(viewer).get('/api/recovery/policies');
    expect(list.body.find((p: { id: string }) => p.id === id).monitorCount).toBe(1);
    for (const p of list.body) expectShape(p, 'RecoveryPolicy');

    const invalid: Record<string, unknown>[] = [
      { ...POLICY, actions: [] },
      { ...POLICY, actions: ['RUN_SHELL'] },
      { ...POLICY, backoffMultiplier: null },
      { ...POLICY, backoffMultiplier: 11 },
      { ...POLICY, webhookUrl: null },
      { ...POLICY, webhookUrl: 'http://169.254.169.254/latest' },
      { ...POLICY, maxBackoffSeconds: 5 },
      { ...POLICY, actionTimeoutSeconds: 61 },
    ];
    for (const body of invalid) expect((await as(admin).post('/api/recovery/policies', body)).status, JSON.stringify(body)).toBe(400);
    expect((await as(member).put(`/api/recovery/policies/${id}`, POLICY)).status).toBe(403);
  });

  it('approves or rejects pending executions exactly once', async () => {
    const policy = (await as(admin).post('/api/recovery/policies', { ...POLICY, name: `Policy ${++policySeq}` })).body;
    const mid = await freshMonitor();
    const inc = await seed.incident(admin.orgId, mid);
    const exec = await seed.execution(admin.orgId, inc, mid, policy.id);

    expect((await as(member).post(`/api/recovery/executions/${exec}/approve`)).status).toBe(403);
    const results = await Promise.all([
      as(admin).post(`/api/recovery/executions/${exec}/approve`),
      as(admin).post(`/api/recovery/executions/${exec}/approve`),
      as(admin).post(`/api/recovery/executions/${exec}/reject`),
    ]);
    const ok = results.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    expect(results.filter((r) => r.status === 400).every((r) => r.body.message === 'Execution is not awaiting approval')).toBe(true);
    expectShape(ok[0]!.body, 'RecoveryExecution');
    expect(['SCHEDULED', 'REJECTED']).toContain(ok[0]!.body.status);

    // Only one active execution per incident is allowed (partial unique index), so use another incident.
    const mid2 = await freshMonitor();
    const inc2 = await seed.incident(admin.orgId, mid2);
    const exec2 = await seed.execution(admin.orgId, inc2, mid2, policy.id);
    const rejected = await as(admin).post(`/api/recovery/executions/${exec2}/reject`);
    expect(rejected.body.status).toBe('REJECTED');
    expect(rejected.body.finishedAt).toBeTruthy();

    const page = await as(viewer).get('/api/recovery/executions');
    expectPage(page.body, 'RecoveryExecution');
    expect((await as(viewer).get('/api/recovery/executions?status=REJECTED')).body.content.every((e: { status: string }) => e.status === 'REJECTED')).toBe(true);
    const forInc = await as(viewer).get(`/api/recovery/executions/by-incident/${inc}`);
    expect(forInc.body).toHaveLength(1);
    for (const e of forInc.body) expectShape(e, 'RecoveryExecution');
    const stats = await as(viewer).get('/api/recovery/stats');
    expectShape(stats.body, 'RecoveryStats');

    // Manually resolving the incident cancels recovery that is still pending.
    const exec3 = await seed.execution(admin.orgId, inc2, mid2, policy.id);
    await as(member).post(`/api/incidents/${inc2}/status`, { status: 'RESOLVED' });
    expect((await t.ctx.prisma.recoveryExecution.findUnique({ where: { id: exec3 } }))!.status).toBe('CANCELLED');
  });

  it('deletes policies and detaches them from monitors', async () => {
    const p = (await as(admin).post('/api/recovery/policies', { ...POLICY, name: `Policy ${++policySeq}` })).body;
    await as(admin).put(`/api/monitors/${monitorId}`, monitorBody({ name: 'Payments', recoveryPolicyId: p.id }));
    const del = await as(admin).delete(`/api/recovery/policies/${p.id}`);
    expect(del.status, JSON.stringify(del.body)).toBe(204);
    expect((await as(admin).get(`/api/monitors/${monitorId}`)).body.recoveryPolicyId ?? null).toBeNull();
    expect((await as(admin).get(`/api/recovery/policies/${p.id}`)).status).toBe(404);
  });
});
