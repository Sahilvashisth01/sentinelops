import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { Client, type IMessage } from '@stomp/stompjs';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createContext } from '../../src/bootstrap/context.js';
import { loadConfig } from '../../src/config/env.js';
import { EVENTS_CHANNEL, EVENTS_STREAM, EventPublisher } from '../../src/realtime/eventPublisher.js';
import { JwtService } from '../../src/security/jwt.js';
import { api, monitorBody, registerUser, TEST_JWT_SECRET, testEnv, type Session } from '../support/app.js';
import { RawStomp, startApiNode, type ApiNode } from '../support/realtime.js';
import { sleep, until } from '../support/wait.js';

/**
 * Real-time layer against real PostgreSQL + Redis: STOMP over `ws` on a real HTTP server, Redis Pub/Sub fan-out,
 * stream-based replay. Two API nodes share one Redis like a scaled-out deployment.
 */
describe('realtime: STOMP over WebSocket with Redis coordination', () => {
  let a: ApiNode;
  let b: ApiNode;
  let alice: Session;
  let bob: Session;
  const clients: RawStomp[] = [];
  const track = (c: RawStomp) => (clients.push(c), c);
  const topic = (orgId: string, t?: string) => `/topic/org.${orgId}${t ? `.${t}` : ''}`;

  beforeAll(async () => {
    a = await startApiNode({}, { heartbeatMs: 1000, membershipRecheckMs: 500, maxSessionsPerUser: 5 });
    b = await startApiNode();
    alice = await registerUser(a.app, { org: 'Alice Org' });
    bob = await registerUser(a.app, { org: 'Bob Org' });
  });
  afterEach(() => {
    for (const c of clients.splice(0)) c.close();
  });
  afterAll(async () => {
    await a?.close();
    await b?.close();
  });

  // ------------------------------------------------------------------ handshake and authentication

  describe('handshake and CONNECT authentication', () => {
    it('serves STOMP on /ws only, negotiating the v12.stomp sub-protocol', async () => {
      const c = track(await RawStomp.open(a.wsUrl));
      expect(c.ws.protocol).toBe('v12.stomp');
      await expect(RawStomp.open(`ws://127.0.0.1:${a.port}/other`)).rejects.toThrow('HTTP 404');
    });

    it('accepts configured and same-origin browser origins and rejects foreign ones (Spring setAllowedOrigins)', async () => {
      track(await RawStomp.open(a.wsUrl, { origin: 'http://localhost:5173' }));
      track(await RawStomp.open(a.wsUrl, { origin: `http://127.0.0.1:${a.port}` }));
      await expect(RawStomp.open(a.wsUrl, { origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
    });

    it('rejects CONNECT without a token, with an invalid token and with an expired token', async () => {
      const none = track(await RawStomp.connect(a.wsUrl, null));
      expect(none.error?.headers.message).toBe('Missing token');
      expect(await none.waitClosed()).toBe(1000);
      expect(none.connected).toBe(false);

      const forged = jwt.sign({ email: 'x@example.com', typ: 'access' }, 'another-secret-another-secret-another-secret', { issuer: 'sentinelops', subject: alice.userId, expiresIn: 600 });
      const invalid = track(await RawStomp.connect(a.wsUrl, forged));
      expect(invalid.error?.headers.message).toBe('Invalid token');

      const expiredToken = jwt.sign({ email: alice.email, typ: 'access', exp: Math.floor(Date.now() / 1000) - 5 }, TEST_JWT_SECRET, { issuer: 'sentinelops', subject: alice.userId });
      const expired = track(await RawStomp.connect(a.wsUrl, expiredToken));
      expect(expired.error?.headers.message).toBe('Invalid token');

      const garbage = track(await RawStomp.connect(a.wsUrl, 'not.a.jwt'));
      expect(garbage.error?.headers.message).toBe('Invalid token');
    });

    it('refuses frames before CONNECT', async () => {
      const c = track(await RawStomp.open(a.wsUrl));
      c.subscribe(topic(alice.orgId));
      await c.waitFor((f) => f.command === 'ERROR', 'error');
      expect(c.error?.headers.message).toBe('Not authenticated');
      expect(await c.waitClosed()).toBe(1000);
    });

    it('answers CONNECT with CONNECTED (version, heart-beat, user)', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      const f = c.frames.find((x) => x.command === 'CONNECTED')!;
      expect(f.headers.version).toBe('1.2');
      expect(f.headers['heart-beat']).toBe('0,0');
      expect(f.headers['user-name']).toBe(alice.email);
    });

    it('ends the session when its access token expires', async () => {
      const shortLived = new JwtService(TEST_JWT_SECRET, 1500).issueAccessToken(alice.userId, alice.email);
      const c = track(await RawStomp.connect(a.wsUrl, shortLived));
      expect(c.connected).toBe(true);
      await c.waitFor((f) => f.command === 'ERROR', 'expiry error', 5000);
      expect(c.error?.headers.message).toBe('Access token expired');
      await c.waitClosed();
    });

    it('limits concurrent sessions per user', async () => {
      const ok = [];
      for (let i = 0; i < 5; i++) ok.push(track(await RawStomp.connect(a.wsUrl, bob.token)));
      expect(ok.every((c) => c.connected)).toBe(true);
      const sixth = track(await RawStomp.connect(a.wsUrl, bob.token));
      expect(sixth.error?.headers.message).toBe('Too many realtime connections');
    });

    it('closes clients that stop sending heart-beats and sends its own', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token, { 'heart-beat': '1000,1000' }));
      expect(c.frames.find((x) => x.command === 'CONNECTED')!.headers['heart-beat']).toBe('1000,1000');
      // the client never sends anything: the server closes after ~2 missed intervals
      expect(await c.waitClosed(8000)).toBe(1001);
      expect(c.heartbeats).toBeGreaterThanOrEqual(1);
    });
  });

  // ------------------------------------------------------------------ subscription authorization

  describe('subscription authorization', () => {
    it('rejects subscriptions to another organization (cross-tenant)', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      c.subscribe(topic(bob.orgId));
      await c.waitFor((f) => f.command === 'ERROR', 'error');
      expect(c.error?.headers.message).toBe('Not a member of this organization');
      await c.waitClosed();
    });

    it('rejects a random, non-existent organization id', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      c.subscribe(topic(randomUUID()));
      await c.waitFor((f) => f.command === 'ERROR', 'error');
      expect(c.error?.headers.message).toBe('Not a member of this organization');
    });

    it.each([['/topic/org.*'], ['/topic/#'], ['/queue/anything'], ['/topic/org.not-a-uuid'], ['/topic/org.ORG.secrets']])('rejects destination %s', async (dest) => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      c.subscribe(dest.replace('ORG', alice.orgId));
      await c.waitFor((f) => f.command === 'ERROR', 'error');
      expect(c.error?.headers.message).toBe('Subscription destination not allowed');
    });

    it('rejects SEND (server push only), unknown commands and oversized frames', async () => {
      const s1 = track(await RawStomp.connect(a.wsUrl, alice.token));
      s1.send('SEND', { destination: topic(alice.orgId) }, '{"type":"INCIDENT_CREATED"}');
      await s1.waitFor((f) => f.command === 'ERROR', 'error');
      expect(s1.error?.headers.message).toBe('Sending is not supported');

      const s2 = track(await RawStomp.connect(a.wsUrl, alice.token));
      s2.raw('HELLO\n\n\0');
      await s2.waitFor((f) => f.command === 'ERROR', 'error');
      expect(s2.error?.headers.message).toBe('Unsupported command HELLO');

      const s3 = track(await RawStomp.connect(a.wsUrl, alice.token));
      s3.send('SUBSCRIBE', { id: 'x', destination: topic(alice.orgId), padding: 'p'.repeat(20_000) });
      await s3.waitFor((f) => f.command === 'ERROR', 'error');
      expect(s3.error?.headers.message).toBe('Message too large');
    });

    it('disconnects a subscriber whose membership is revoked', async () => {
      const carol = await registerUser(a.app, { org: 'Carol Org' });
      const membership = await a.ctx.prisma.organizationMember.create({ data: { organizationId: alice.orgId, userId: carol.userId, role: 'VIEWER' } });
      const c = track(await RawStomp.connect(a.wsUrl, carol.token));
      await c.subscribed(topic(alice.orgId));
      await a.ctx.prisma.organizationMember.delete({ where: { id: membership.id } });
      await a.modules.memberships.evict(alice.orgId, carol.userId);
      await c.waitFor((f) => f.command === 'ERROR', 'revocation', 5000);
      expect(c.error?.headers.message).toBe('Membership revoked');
      await c.waitClosed();
    });
  });

  // ------------------------------------------------------------------ delivery

  describe('event delivery', () => {
    it('delivers a REST-triggered change to members only, as the Java contract shaped it', async () => {
      const mine = track(await RawStomp.connect(a.wsUrl, alice.token));
      await mine.subscribed(topic(alice.orgId));
      const other = track(await RawStomp.connect(a.wsUrl, bob.token));
      await other.subscribed(topic(bob.orgId));

      const created = await api(a.app, alice).post('/api/monitors', monitorBody());
      expect(created.status).toBe(201);
      const [e] = await mine.waitForEvent('MONITOR_STATUS_CHANGED');
      expect(e).toMatchObject({ type: 'MONITOR_STATUS_CHANGED', organizationId: alice.orgId, payload: { monitorId: created.body.id } });
      expect(typeof (e as { occurredAt?: string } & typeof e).occurredAt).toBe('string');
      const msg = mine.messages()[0]!;
      expect(msg.headers.destination).toBe(topic(alice.orgId));
      expect(msg.headers.subscription).toBe('sub-0');
      expect(msg.headers['content-type']).toBe('application/json');
      expect(msg.headers['x-event-id']).toBe(e!.id);

      await sleep(300);
      expect(other.events()).toHaveLength(0);
    });

    it('filters typed topics (.monitors / .incidents / .alerts / .recovery)', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c.subscribed(topic(alice.orgId, 'incidents'), 'inc');
      await c.subscribed(topic(alice.orgId, 'recovery'), 'rec');
      for (const type of ['MONITOR_STATUS_CHANGED', 'INCIDENT_CREATED', 'ALERT_FAILED', 'RECOVERY_UPDATED'] as const) {
        await a.modules.events.publishAsync(type, alice.orgId, { n: type });
      }
      await c.waitForEvent('RECOVERY_UPDATED');
      await sleep(200);
      expect(c.messages().map((m) => [m.headers.subscription, m.event.type])).toEqual([
        ['inc', 'INCIDENT_CREATED'],
        ['rec', 'RECOVERY_UPDATED'],
      ]);
    });

    it('fans out events published by another process (worker) to clients of every API node exactly once', async () => {
      const onA = track(await RawStomp.connect(a.wsUrl, alice.token));
      await onA.subscribed(topic(alice.orgId));
      const onB = track(await RawStomp.connect(b.wsUrl, alice.token));
      await onB.subscribed(topic(alice.orgId));

      // a separate "worker" process: own context and Redis connection, no broker
      const worker = createContext(loadConfig(testEnv({ SENTINELOPS_ROLE: 'worker' })));
      const publisher = new EventPublisher(worker.redis);
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push(await publisher.publishAsync('INCIDENT_UPDATED', alice.orgId, { i }));
      await worker.lifecycle.shutdown(2000);

      for (const c of [onA, onB]) {
        const got = await c.waitForEvent('INCIDENT_UPDATED', 5);
        await sleep(200);
        expect(c.events('INCIDENT_UPDATED').map((e) => e.id)).toEqual(ids);
        expect(got.map((e) => e.payload.i)).toEqual([0, 1, 2, 3, 4]);
      }
    });

    it('drops duplicate deliveries of the same event (re-published by id)', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c.subscribed(topic(alice.orgId));
      const id = await a.modules.events.publishAsync('INCIDENT_CREATED', alice.orgId, { dup: true });
      await c.waitForEvent('INCIDENT_CREATED');
      // the same event arriving again (e.g. a retried publish or a second relay path)
      const copy = JSON.stringify({ id, type: 'INCIDENT_CREATED', organizationId: alice.orgId, payload: { dup: true }, occurredAt: new Date().toISOString() });
      await a.ctx.redis.publish(EVENTS_CHANNEL, copy);
      await a.ctx.redis.publish(EVENTS_CHANNEL, copy);
      await a.modules.events.publishAsync('INCIDENT_RESOLVED', alice.orgId, {});
      await c.waitForEvent('INCIDENT_RESOLVED');
      expect(c.events('INCIDENT_CREATED')).toHaveLength(1);
    });

    it('delivers out-of-order arrivals with their ids so clients can order and de-duplicate them', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c.subscribed(topic(alice.orgId));
      const later = JSON.stringify({ id: '9999999999998-1', type: 'INCIDENT_UPDATED', organizationId: alice.orgId, payload: { v: 2 }, occurredAt: new Date().toISOString() });
      const earlier = JSON.stringify({ id: '9999999999998-0', type: 'INCIDENT_UPDATED', organizationId: alice.orgId, payload: { v: 1 }, occurredAt: new Date().toISOString() });
      await a.ctx.redis.publish(EVENTS_CHANNEL, later);
      await a.ctx.redis.publish(EVENTS_CHANNEL, earlier);
      const got = await c.waitForEvent('INCIDENT_UPDATED', 2);
      expect(got.map((e) => e.id)).toEqual(['9999999999998-1', '9999999999998-0']);
      expect(c.messages().map((m) => m.headers['x-event-id'])).toEqual(['9999999999998-1', '9999999999998-0']);
    });

    it('drops malformed or foreign messages on the channel', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c.subscribed(topic(alice.orgId));
      await a.ctx.redis.publish(EVENTS_CHANNEL, 'not json');
      await a.ctx.redis.publish(EVENTS_CHANNEL, JSON.stringify({ type: 'DROP_TABLES', organizationId: alice.orgId, payload: {} }));
      await a.ctx.redis.publish(EVENTS_CHANNEL, JSON.stringify({ id: 'x; y', type: 'INCIDENT_CREATED', organizationId: alice.orgId, payload: {} }));
      await a.modules.events.publishAsync('METRICS_UPDATED', alice.orgId, {});
      await c.waitForEvent('METRICS_UPDATED');
      expect(c.events().map((e) => e.type)).toEqual(['METRICS_UPDATED']);
    });

    it('publishes nothing when the database transaction fails (events are flushed only after commit)', async () => {
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c.subscribed(topic(alice.orgId));
      // a transaction that queued events and then failed: nothing may reach clients
      await expect(
        a.modules.incidentEngine.inTransaction(async (tx, pending) => {
          await tx.$executeRaw`SELECT 1`;
          pending.push(['INCIDENT_CREATED', alice.orgId, { rolledBack: true }]);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      // approve() of an unknown execution fails inside its transaction
      const missing = await api(a.app, alice).post(`/api/recovery/executions/${randomUUID()}/approve`);
      expect(missing.status).toBe(404);
      // and a REST change rejected by validation inside the service never emits MONITOR_STATUS_CHANGED
      const bad = await api(a.app, alice).post('/api/monitors', monitorBody({ url: 'http://169.254.169.254/latest' }));
      expect(bad.status).toBe(400);
      await a.modules.events.publishAsync('METRICS_UPDATED', alice.orgId, { marker: true });
      await c.waitForEvent('METRICS_UPDATED');
      expect(c.events().map((e) => e.type)).toEqual(['METRICS_UPDATED']);
    });
  });

  // ------------------------------------------------------------------ reconnection and missed-event recovery

  describe('reconnect and replay', () => {
    it('replays exactly the missed events of the organization after x-last-event-id, then continues live', async () => {
      const first = track(await RawStomp.connect(a.wsUrl, alice.token));
      await first.subscribed(topic(alice.orgId));
      await a.modules.events.publishAsync('INCIDENT_CREATED', alice.orgId, { n: 1 });
      const [seen] = await first.waitForEvent('INCIDENT_CREATED');
      first.close(); // connection lost

      const missed = [];
      missed.push(await a.modules.events.publishAsync('INCIDENT_UPDATED', alice.orgId, { n: 2 }));
      await a.modules.events.publishAsync('INCIDENT_UPDATED', bob.orgId, { n: 'bob' });
      missed.push(await a.modules.events.publishAsync('INCIDENT_RESOLVED', alice.orgId, { n: 3 }));

      // reconnect to the *other* node with the last id it saw
      const again = track(await RawStomp.connect(b.wsUrl, alice.token));
      await again.subscribed(topic(alice.orgId), 'sub-1', { 'x-last-event-id': seen!.id! });
      await until(async () => again.events().length, (n) => n >= 2, 5000, 'replay');
      expect(again.messages().map((m) => [m.event.id, m.headers['x-replay']])).toEqual(missed.map((id) => [id, 'true']));
      expect(again.events().every((e) => e.organizationId === alice.orgId)).toBe(true);

      const live = await a.modules.events.publishAsync('METRICS_UPDATED', alice.orgId, {});
      await again.waitForEvent('METRICS_UPDATED');
      const last = again.messages().at(-1)!;
      expect(last.event.id).toBe(live);
      expect(last.headers['x-replay']).toBeUndefined();
    });

    it('replays only the event types of a typed topic', async () => {
      const cursor = await a.modules.events.publishAsync('METRICS_UPDATED', alice.orgId, {});
      await a.modules.events.publishAsync('MONITOR_STATUS_CHANGED', alice.orgId, {});
      const rec = await a.modules.events.publishAsync('RECOVERY_COMPLETED', alice.orgId, {});
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c.subscribed(topic(alice.orgId, 'recovery'), 'r', { 'x-last-event-id': cursor! });
      await c.waitForEvent('RECOVERY_COMPLETED');
      await sleep(200);
      expect(c.events().map((e) => e.id)).toEqual([rec]);
    });

    it('does not duplicate events that arrive live while the replay is running', async () => {
      const cursor = await a.modules.events.publishAsync('METRICS_UPDATED', alice.orgId, {});
      const ids = [];
      for (let i = 0; i < 20; i++) ids.push(await a.modules.events.publishAsync('INCIDENT_UPDATED', alice.orgId, { i }));
      const c = track(await RawStomp.connect(a.wsUrl, alice.token));
      c.subscribe(topic(alice.orgId), 'sub-0', { 'x-last-event-id': cursor! });
      // publish concurrently with the replay
      const concurrent = Promise.all(Array.from({ length: 10 }, (_, i) => a.modules.events.publishAsync('INCIDENT_UPDATED', alice.orgId, { live: i })));
      ids.push(...(await concurrent));
      await until(async () => c.events().length, (n) => n >= 30, 5000, 'all events');
      await sleep(300);
      const got = c.events().map((e) => e.id!);
      expect(new Set(got).size).toBe(got.length);
      expect(new Set(got)).toEqual(new Set(ids));
    });

    it('asks the client to resynchronize when the missed range was trimmed (gap) or Redis was reset', async () => {
      const c1 = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c1.subscribed(topic(alice.orgId), 's', { 'x-last-event-id': '99999999999999-0' });
      const [reset] = await c1.waitForEvent('RESYNC');
      expect(reset!.payload.reason).toBe('reset');
      expect(reset!.id).toBeUndefined();

      const old = await a.modules.events.publishAsync('METRICS_UPDATED', alice.orgId, {});
      await a.modules.events.publishAsync('METRICS_UPDATED', alice.orgId, {});
      await a.ctx.redis.xtrim(EVENTS_STREAM, 'MAXLEN', 1);
      const c2 = track(await RawStomp.connect(a.wsUrl, alice.token));
      await c2.subscribed(topic(alice.orgId), 's', { 'x-last-event-id': old! });
      const [gap] = await c2.waitForEvent('RESYNC');
      expect(gap!.payload.reason).toBe('gap');
    });

    it('closes sessions with 1001 on graceful API shutdown so clients reconnect elsewhere and replay', async () => {
      const node = await startApiNode();
      const c = track(await RawStomp.connect(node.wsUrl, alice.token));
      await c.subscribed(topic(alice.orgId));
      const before = await a.modules.events.publishAsync('INCIDENT_CREATED', alice.orgId, {});
      await c.waitForEvent('INCIDENT_CREATED');

      const stopping = node.close();
      expect(await c.waitClosed(5000)).toBe(1001);
      expect(c.closeReason).toBe('Server shutting down');
      await stopping;
      await expect(RawStomp.open(node.wsUrl)).rejects.toThrow();

      const during = await a.modules.events.publishAsync('INCIDENT_UPDATED', alice.orgId, { during: 'restart' });
      const restarted = await startApiNode({ SERVER_PORT: String(node.port) });
      try {
        const back = track(await RawStomp.connect(restarted.wsUrl, alice.token));
        await back.subscribed(topic(alice.orgId), 'sub-0', { 'x-last-event-id': before! });
        const [e] = await back.waitForEvent('INCIDENT_UPDATED');
        expect(e!.id).toBe(during);
      } finally {
        await restarted.close();
      }
    });
  });

  // ------------------------------------------------------------------ the dashboard's own client library

  describe('@stomp/stompjs (the React dashboard client) compatibility', () => {
    it('connects, receives organization events and reconnects automatically after the connection drops', async () => {
      const received: string[] = [];
      let connects = 0;
      const client = new Client({
        webSocketFactory: () => new WebSocket(a.wsUrl, ['v12.stomp', 'v11.stomp', 'v10.stomp']) as unknown as globalThis.WebSocket,
        connectHeaders: { Authorization: `Bearer ${alice.token}` },
        reconnectDelay: 200,
        heartbeatIncoming: 1000,
        heartbeatOutgoing: 1000,
        onConnect: () => {
          connects++;
          client.subscribe(`/topic/org.${alice.orgId}`, (m: IMessage) => received.push((JSON.parse(m.body) as { type: string }).type));
        },
      });
      client.activate();
      try {
        await until(async () => connects, (n) => n === 1, 5000, 'stompjs connect');
        await sleep(200);
        await api(a.app, alice).post('/api/monitors', monitorBody());
        await until(async () => received, (r) => r.includes('MONITOR_STATUS_CHANGED'), 5000, 'event');

        // drop every connection of this node (network blip)
        for (const s of (a.realtime.broker as unknown as { sessions: Set<{ ws: WebSocket }> }).sessions) s.ws.terminate();
        await until(async () => connects, (n) => n === 2, 5000, 'stompjs reconnect');
        await sleep(200);
        await a.modules.events.publishAsync('INCIDENT_CREATED', alice.orgId, {});
        await until(async () => received, (r) => r.includes('INCIDENT_CREATED'), 5000, 'event after reconnect');

        // heart-beats keep an idle connection open beyond several heart-beat intervals
        await sleep(3500);
        expect(client.connected).toBe(true);
        expect(connects).toBe(2);
      } finally {
        await client.deactivate();
      }
    });
  });

  describe('handshake rate limiting', () => {
    it('limits WebSocket handshakes per client IP (X-Forwarded-For honoured only from trusted proxies)', async () => {
      const limited = await startApiNode({ RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_WS_CONNECT: '3' });
      try {
        const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
        const viaProxy = { headers: { 'X-Forwarded-For': ip } }; // the test client connects from loopback = trusted proxy
        for (let i = 0; i < 3; i++) track(await RawStomp.open(limited.wsUrl, viaProxy));
        await expect(RawStomp.open(limited.wsUrl, viaProxy)).rejects.toThrow('HTTP 429');
        // another client IP has its own budget
        track(await RawStomp.open(limited.wsUrl, { headers: { 'X-Forwarded-For': `198.51.100.${Math.floor(Math.random() * 200) + 1}` } }));
      } finally {
        for (const c of clients.splice(0)) c.close();
        await limited.close();
      }
    });
  });
});
