import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, monitorBody, PASSWORD, registerUser, uniqueEmail, type Session, type TestApp } from '../support/app.js';
import { Seeder } from '../support/seed.js';
import { expectPage, expectShape } from '../support/shapes.js';

describe('organizations, notifications, status pages and maintenance', () => {
  let t: TestApp;
  let admin: Session;
  let seed: Seeder;
  beforeAll(async () => {
    t = createTestApp();
    seed = new Seeder(t.ctx.prisma);
    admin = await registerUser(t.app);
  });
  afterAll(() => t.close());
  const as = (s: Session) => api(t.app, s);

  describe('organizations and team', () => {
    it('creates, lists and renames organizations', async () => {
      const created = await as(admin).post('/api/organizations', { name: 'Second Org' });
      expect(created.status).toBe(201);
      expectShape(created.body, 'Organization');
      expect(created.body).toMatchObject({ role: 'ADMIN', slug: expect.stringMatching(/^second-org/) });
      const dup = await as(admin).post('/api/organizations', { name: 'Second Org' });
      expect(dup.body.slug).not.toBe(created.body.slug);

      const list = await as(admin).get('/api/organizations');
      for (const o of list.body) expectShape(o, 'Organization');
      expect(list.body.map((o: { id: string }) => o.id)).toEqual(expect.arrayContaining([admin.orgId, created.body.id]));

      const renamed = await as(admin).put(`/api/organizations/${created.body.id}`, { name: 'Renamed', checkRetentionDays: 14 });
      expect(renamed.body).toMatchObject({ name: 'Renamed', checkRetentionDays: 14 });
      expect((await as(admin).put(`/api/organizations/${created.body.id}`, { name: 'R', checkRetentionDays: 999 })).status).toBe(400);
      expect((await as(admin).post('/api/organizations', { name: 'x' })).status).toBe(400);
    });

    it('adds members, invites new users and enforces the last-admin rule', async () => {
      const existing = await registerUser(t.app);
      const added = await as(admin).post(`/api/organizations/${admin.orgId}/members`, { email: existing.email.toUpperCase(), role: 'MEMBER' });
      expect(added.status).toBe(201);
      expectShape(added.body.member, 'Member');
      expect((await as(admin).post(`/api/organizations/${admin.orgId}/members`, { email: existing.email, role: 'VIEWER' })).status).toBe(409);

      const inviteEmail = uniqueEmail('invitee');
      const invited = await as(admin).post(`/api/organizations/${admin.orgId}/members`, { email: inviteEmail, role: 'VIEWER' });
      expect(invited.status).toBe(201);
      expectShape(invited.body.invitation, 'Invitation');
      expect(invited.body.devInviteToken).toBeTruthy();
      expect(t.mail.sent.some((m) => m.to === inviteEmail)).toBe(true);
      const invitations = await as(admin).get(`/api/organizations/${admin.orgId}/invitations`);
      expect(invitations.body.map((i: { email: string }) => i.email)).toContain(inviteEmail);

      // The invitee registers and accepts; a different user cannot use the token.
      const stranger = await registerUser(t.app);
      const wrong = await as(stranger).post('/api/organizations/invitations/accept', { token: invited.body.devInviteToken });
      expect(wrong.status).toBe(400);
      expect(wrong.body.message).toBe('Invitation was issued for a different e-mail address');
      const invitee = await registerUser(t.app, { email: inviteEmail });
      const accepted = await as(invitee).post('/api/organizations/invitations/accept', { token: invited.body.devInviteToken });
      expect(accepted.status).toBe(200);
      expect(accepted.body.organizationId).toBe(admin.orgId);
      expect((await as(invitee).post('/api/organizations/invitations/accept', { token: invited.body.devInviteToken })).status).toBe(400);
      expect((await as({ ...invitee, orgId: admin.orgId }).get('/api/monitors')).status).toBe(200);

      const members = await as(admin).get(`/api/organizations/${admin.orgId}/members`);
      for (const m of members.body) expectShape(m, 'Member');
      const me = members.body.find((m: { userId: string }) => m.userId === admin.userId);
      const ex = members.body.find((m: { userId: string }) => m.userId === existing.userId);

      const demoteSelf = await as(admin).put(`/api/organizations/${admin.orgId}/members/${me.id}`, { role: 'MEMBER' });
      expect(demoteSelf.status).toBe(400);
      expect(demoteSelf.body.message).toBe('An organization must keep at least one admin');
      expect((await as(admin).delete(`/api/organizations/${admin.orgId}/members/${me.id}`)).status).toBe(400);

      // Role changes take effect immediately (membership cache is evicted).
      const asEx = as({ ...existing, orgId: admin.orgId });
      expect((await asEx.post('/api/monitors', monitorBody())).status).toBe(201);
      expect((await as(admin).put(`/api/organizations/${admin.orgId}/members/${ex.id}`, { role: 'VIEWER' })).body.role).toBe('VIEWER');
      expect((await asEx.post('/api/monitors', monitorBody())).status).toBe(403);
      expect((await as(admin).delete(`/api/organizations/${admin.orgId}/members/${ex.id}`)).status).toBe(204);
      expect((await asEx.get('/api/monitors')).status).toBe(403);

      const another = await as(admin).post(`/api/organizations/${admin.orgId}/members`, { email: uniqueEmail('rev'), role: 'VIEWER' });
      expect((await as(admin).delete(`/api/organizations/${admin.orgId}/invitations/${another.body.invitation.id}`)).status).toBe(204);
    });

    it('records audit logs with actor, IP and correlation id', async () => {
      const s = await registerUser(t.app);
      await request(t.app).post('/api/monitors').set('Authorization', `Bearer ${s.token}`).set('X-Organization-Id', s.orgId).set('X-Correlation-Id', 'corr-audit-1').send(monitorBody());
      const logs = await as(s).get('/api/audit-logs?size=5');
      expectPage(logs.body, 'AuditLog');
      const row = logs.body.content.find((l: { action: string }) => l.action === 'MONITOR_CREATED');
      expect(row).toMatchObject({ correlationId: 'corr-audit-1', actorLabel: s.email, resourceType: 'MONITOR' });
      expect(row.ipAddress).toBeTruthy();
      expect((await as(s).get('/api/audit-logs?action=MONITOR_CREATED')).body.content.every((l: { action: string }) => l.action === 'MONITOR_CREATED')).toBe(true);
    });
  });

  describe('alert channels, deliveries and inbox', () => {
    it('manages channels with masked configuration', async () => {
      const email = await as(admin).post('/api/notifications/channels', { name: 'On-call mail', type: 'EMAIL', config: { recipients: ['a@example.com', 'b@example.com'] }, minSeverity: 'MAJOR' });
      expect(email.status).toBe(201);
      expectShape(email.body, 'NotificationChannel');
      expect(email.body).toMatchObject({ configHint: 'a@example.com +1', minSeverity: 'MAJOR', enabled: true, notifyOnOpen: true });

      const slack = await as(admin).post('/api/notifications/channels', { name: 'Slack', type: 'SLACK', config: { webhookUrl: 'https://hooks.slack.com/services/T0/B0/SECRETXYZ' } });
      expect(slack.status).toBe(201);
      expect(slack.body.configHint).toBe('hooks.slack.com/…TXYZ');
      expect(JSON.stringify(slack.body)).not.toContain('SECRETXYZ');

      const mid = (await as(admin).post('/api/monitors', monitorBody())).body.id;
      const hook = await as(admin).post('/api/notifications/channels', { name: 'Hook', type: 'WEBHOOK', config: { webhookUrl: 'https://hooks.example.com/x?k=1', secret: 's3cr3t' }, monitorIds: [mid] });
      expect(hook.body).toMatchObject({ configHint: 'https://hooks.example.com/… (signed)', monitorIds: [mid] });

      const bad: Record<string, unknown>[] = [
        { name: 'x', type: 'EMAIL', config: { recipients: [] } },
        { name: 'x', type: 'EMAIL', config: { recipients: ['not-an-email'] } },
        { name: 'x', type: 'SLACK', config: { webhookUrl: 'https://evil.example.com/' } },
        { name: 'x', type: 'WEBHOOK', config: {} },
        { name: 'x', type: 'WEBHOOK', config: { webhookUrl: 'http://10.1.2.3/' } },
        { name: 'x', type: 'PAGERDUTY', config: {} },
        { name: 'x', type: 'WEBHOOK', config: { webhookUrl: 'https://hooks.example.com/' }, monitorIds: ['00000000-0000-4000-8000-000000000000'] },
      ];
      for (const b of bad) expect((await as(admin).post('/api/notifications/channels', b)).status, JSON.stringify(b)).toBe(400);
      expect((await as(admin).post('/api/notifications/channels', { name: 'Slack', type: 'SLACK', config: { webhookUrl: 'https://hooks.slack.com/services/x' } })).status).toBe(409);

      // Update keeps the stored secret when the client omits it, and the type is immutable.
      const upd = await as(admin).put(`/api/notifications/channels/${hook.body.id}`, { name: 'Hook 2', type: 'WEBHOOK', config: { webhookUrl: 'https://hooks.example.com/y' }, enabled: false });
      expect(upd.status).toBe(200);
      expect(upd.body).toMatchObject({ name: 'Hook 2', enabled: false });
      expect((await as(admin).put(`/api/notifications/channels/${hook.body.id}`, { name: 'Hook 2', type: 'EMAIL', config: { recipients: ['a@example.com'] } })).body.message).toBe('Channel type cannot be changed');

      const list = await as(admin).get('/api/notifications/channels');
      for (const c of list.body) expectShape(c, 'NotificationChannel');
      expect((await as(admin).delete(`/api/notifications/channels/${email.body.id}`)).status).toBe(204);
      expect((await as(admin).delete(`/api/notifications/channels/${email.body.id}`)).status).toBe(404);
    });

    it('lists delivery history and re-queues failed deliveries once', async () => {
      const ch = (await as(admin).post('/api/notifications/channels', { name: `Hist ${Date.now()}`, type: 'WEBHOOK', config: { webhookUrl: 'https://hooks.example.com/h' } })).body;
      const failed = await seed.delivery(admin.orgId, ch.id, 'FAILED');
      const sent = await seed.delivery(admin.orgId, ch.id, 'SENT');
      const page = await as(admin).get(`/api/notifications/deliveries?channelId=${ch.id}`);
      expectPage(page.body, 'Delivery');
      expect(page.body.totalElements).toBe(2);
      expect(page.body.content[0].channelName).toBe(ch.name);
      expect((await as(admin).get(`/api/notifications/deliveries?status=FAILED&channelId=${ch.id}`)).body.content.map((d: { id: string }) => d.id)).toEqual([failed]);

      const retry = await as(admin).post(`/api/notifications/deliveries/${failed}/retry`);
      expect(retry.status).toBe(202);
      expect(retry.text).toBe('');
      const row = await t.ctx.prisma.notificationEvent.findUnique({ where: { id: failed } });
      expect(row).toMatchObject({ status: 'PENDING', attempts: 0 });
      expect((await as(admin).post(`/api/notifications/deliveries/${failed}/retry`)).body.message).toBe('Only failed deliveries can be retried');
      expect((await as(admin).post(`/api/notifications/deliveries/${sent}/retry`)).status).toBe(400);
    });

    it('serves the per-user in-app inbox', async () => {
      const s = await registerUser(t.app);
      const n1 = await seed.inbox(s.orgId, s.userId, 'one');
      await seed.inbox(s.orgId, s.userId, 'two');
      const other = await registerUser(t.app);
      await seed.inbox(other.orgId, other.userId, 'not yours');

      const inbox = await as(s).get('/api/notifications/inbox');
      expect(inbox.body.unread).toBe(2);
      for (const i of inbox.body.items) expectShape(i, 'InAppNotification');
      expect(inbox.body.items.map((i: { title: string }) => i.title)).not.toContain('not yours');
      expect((await as(s).post(`/api/notifications/inbox/${n1}/read`)).status).toBe(204);
      expect((await as(s).get('/api/notifications/inbox')).body.unread).toBe(1);
      expect((await as(s).post('/api/notifications/inbox/read-all')).status).toBe(204);
      expect((await as(s).get('/api/notifications/inbox')).body.unread).toBe(0);
    });
  });

  describe('status pages and maintenance', () => {
    it('publishes a public status page without private details', async () => {
      const m = (await as(admin).post('/api/monitors', monitorBody({ name: 'Secret Internal Name', url: 'https://internal-billing.example.com/health', authType: 'BEARER', auth: { token: 'tok-PUBLIC-LEAK' } }))).body;
      await seed.checks(admin.orgId, m.id, [{ at: new Date(Date.now() - 3600_000), result: 'SUCCESS', ms: 100, status: 200 }]);
      const slug = `acme-${Date.now().toString(36)}`;
      const page = await as(admin).post('/api/status-pages', { title: 'Acme Status', slug, published: true, components: [{ monitorId: m.id, displayName: 'Billing' }] });
      expect(page.status).toBe(201);
      expectShape(page.body, 'StatusPage');
      expect(page.body.publicUrl).toBe(`http://app.test/status/${slug}`);
      expect((await as(admin).post('/api/status-pages', { title: 'Dup', slug })).status).toBe(409);
      expect((await as(admin).post('/api/status-pages', { title: 'Bad', slug: 'Bad Slug' })).status).toBe(400);
      expect((await as(admin).post('/api/status-pages', { title: 'Twice', slug: `${slug}-2`, components: [{ monitorId: m.id, displayName: 'a' }, { monitorId: m.id, displayName: 'b' }] })).status).toBe(400);

      const ann = await as(admin).post(`/api/status-pages/${page.body.id}/announcements`, { kind: 'MAINTENANCE', title: 'DB upgrade', body: 'Short downtime' });
      expect(ann.status, JSON.stringify(ann.body)).toBe(201);
      expectShape(ann.body, 'Announcement');
      await seed.incident(admin.orgId, m.id, { title: 'Secret Internal Name is down' });

      const pub = await request(t.app).get(`/api/public/status/${slug}`);
      expect(pub.status).toBe(200);
      expect(pub.headers['cache-control']).toBe('max-age=15, public');
      expectShape(pub.body, 'PublicStatus');
      expect(pub.body.components[0].name).toBe('Billing');
      expect(pub.body.announcements.map((a: { title: string }) => a.title)).toContain('DB upgrade');
      const text = JSON.stringify(pub.body);
      for (const secret of ['internal-billing', 'tok-PUBLIC-LEAK', m.id, admin.orgId, 'Secret Internal Name']) expect(text).not.toContain(secret);
      expect(pub.body.activeIncidents).toHaveLength(1);

      // Unpublishing hides the page (after the 15 s public cache is evicted on update).
      await as(admin).put(`/api/status-pages/${page.body.id}`, { title: 'Acme Status', slug, published: false, components: [] });
      expect((await request(t.app).get(`/api/public/status/${slug}`)).status).toBe(404);
      expect((await request(t.app).get('/api/public/status/does-not-exist')).status).toBe(404);
      expect((await request(t.app).get('/api/public/status/..%2F..')).status).toBe(404);

      expect((await as(admin).delete(`/api/status-pages/${page.body.id}/announcements/${ann.body.id}`)).status).toBe(204);
      expect((await as(admin).get('/api/status-pages')).body.map((p: { id: string }) => p.id)).toContain(page.body.id);
      expect((await as(admin).delete(`/api/status-pages/${page.body.id}`)).status).toBe(204);
    });

    it('manages maintenance windows', async () => {
      const m = (await as(admin).post('/api/monitors', monitorBody())).body;
      const now = Date.now();
      const w = await as(admin).post('/api/maintenance-windows', { title: 'Deploy', monitorId: m.id, startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 3600_000).toISOString() });
      expect(w.status).toBe(201);
      expectShape(w.body, 'MaintenanceWindow');
      expect(w.body).toMatchObject({ active: true, monitorName: m.name });
      const org = await as(admin).post('/api/maintenance-windows', { title: 'Org-wide', startsAt: new Date(now + 86400_000).toISOString(), endsAt: new Date(now + 90000_000).toISOString() });
      expect(org.body).toMatchObject({ active: false });
      expect((await as(admin).post('/api/maintenance-windows', { title: 'Backwards', startsAt: new Date(now).toISOString(), endsAt: new Date(now - 1).toISOString() })).body.message).toBe('endsAt must be after startsAt');
      expect((await as(admin).post('/api/maintenance-windows', { title: 'Long', startsAt: new Date(now).toISOString(), endsAt: new Date(now + 31 * 86400_000).toISOString() })).body.message).toBe('Maintenance windows may not exceed 30 days');
      const noDates = await as(admin).post('/api/maintenance-windows', { title: 'No dates' });
      expect(noDates.status).toBe(400);
      expect(noDates.body.errors).toEqual(expect.arrayContaining([{ field: 'startsAt', message: 'must not be null' }, { field: 'endsAt', message: 'must not be null' }]));
      const list = await as(admin).get('/api/maintenance-windows');
      expect(list.body.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([w.body.id, org.body.id]));
      expect((await as(admin).delete(`/api/maintenance-windows/${w.body.id}`)).status).toBe(204);
    });
  });

  it('keeps the password unchanged for the shared helper', () => expect(PASSWORD.length).toBeGreaterThan(8));
});
