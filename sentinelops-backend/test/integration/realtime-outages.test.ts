import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, monitorBody, registerUser, type Session } from '../support/app.js';
import { RawStomp, startApiNode, type ApiNode } from '../support/realtime.js';
import { TargetServer } from '../support/target.js';
import { freePort, hasRedisServer, RedisProcess, sleep, until } from '../support/wait.js';

/**
 * Real-time behaviour while Redis (the transport) fails, using a dedicated, killable redis-server. PostgreSQL keeps
 * working, so the application keeps working: only notifications are lost, and clients are told to resynchronize.
 */
describe.skipIf(!hasRedisServer)('realtime during a Redis outage', () => {
  let redis: RedisProcess;
  let node: ApiNode;
  let s: Session;
  let target: TargetServer;
  const topic = () => `/topic/org.${s.orgId}`;

  beforeAll(async () => {
    redis = new RedisProcess(await freePort());
    await redis.start();
    target = await new TargetServer().start();
    target.on('/broken-hook', { status: 500, body: 'nope' });
    node = await startApiNode({
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: String(redis.port),
      REDIS_DB: '0',
      SSRF_ALLOWED_HOSTS: 'localhost',
      SSRF_ALLOWED_PORTS: `80,443,${target.port}`,
    });
    s = await registerUser(node.app, { org: 'Outage Org' });
  });
  afterAll(async () => {
    await node?.close();
    await redis?.stop();
    await target?.stop();
  });

  it('publishes ALERT_FAILED when an alert delivery fails', async () => {
    const c = await RawStomp.connect(node.wsUrl, s.token);
    try {
      await c.subscribed(`${topic()}.alerts`);
      const ch = await api(node.app, s).post('/api/notifications/channels', { name: 'broken', type: 'WEBHOOK', config: { webhookUrl: target.url('/broken-hook') } });
      expect(ch.status).toBe(201);
      const res = await api(node.app, s).post(`/api/notifications/channels/${ch.body.id}/test`);
      expect(res.body.delivered).toBe(false);
      const [e] = await c.waitForEvent('ALERT_FAILED');
      expect(e!.payload).toMatchObject({ channel: 'broken', eventType: 'TEST', attempts: 1 });
    } finally {
      c.close();
    }
  });

  it('keeps clients connected and the API working while Redis is down, then resynchronizes them', { timeout: 60_000 }, async () => {
    const c = await RawStomp.connect(node.wsUrl, s.token);
    try {
      await c.subscribed(topic());
      const before = await node.modules.events.publishAsync('METRICS_UPDATED', s.orgId, {});
      expect(before).not.toBeNull();
      await c.waitForEvent('METRICS_UPDATED');

      await redis.stop();
      await sleep(500);

      // the WebSocket session survives; REST (PostgreSQL) keeps working, writes included
      expect(c.closeCode).toBeNull();
      const list = await api(node.app, s).get('/api/monitors');
      expect(list.status).toBe(200);
      const created = await api(node.app, s).post('/api/monitors', monitorBody());
      expect(created.status).toBe(201);
      expect(await node.ctx.prisma.monitor.count({ where: { id: created.body.id } })).toBe(1);
      // publishing degrades to "not published" instead of failing the caller
      expect(await node.modules.events.publishAsync('INCIDENT_CREATED', s.orgId, {})).toBeNull();

      // a new client can still connect and subscribe (membership falls back to PostgreSQL); replay is unavailable
      const late = await RawStomp.connect(node.wsUrl, s.token);
      try {
        await late.subscribed(topic(), 'late', { 'x-last-event-id': before! });
        const [resync] = await late.waitForEvent('RESYNC');
        expect(resync!.payload.reason).toBe('unavailable');
      } finally {
        late.close();
      }

      // Redis returns (empty: no persistence) -> subscription restored, clients told to re-read state
      await redis.start();
      const [resync] = await c.waitForEvent('RESYNC', 1, 20_000);
      expect(resync!.payload.reason).toBe('redis-reconnected');
      expect(c.closeCode).toBeNull();

      const after = await until(() => node.modules.events.publishAsync('INCIDENT_UPDATED', s.orgId, { back: true }), (id) => id !== null, 10_000, 'publish after restart');
      const [e] = await c.waitForEvent('INCIDENT_UPDATED');
      expect(e!.id).toBe(after);

      // the old cursor belongs to the lost stream: the server asks for a full resync instead of replaying wrongly
      const again = await RawStomp.connect(node.wsUrl, s.token);
      try {
        await again.subscribed(topic(), 'again', { 'x-last-event-id': before! });
        const [r] = await again.waitForEvent('RESYNC');
        expect(['reset', 'gap']).toContain(r!.payload.reason);
      } finally {
        again.close();
      }
    } finally {
      c.close();
    }
  });
});
