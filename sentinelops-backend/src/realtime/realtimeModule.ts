import type { Server } from 'node:http';
import type { AppContext } from '../bootstrap/context.js';
import type { Modules } from '../bootstrap/modules.js';
import { createRedis } from '../config/redis.js';
import { RateLimiter } from '../security/rateLimiter.js';
import { RealtimeRelay } from './realtimeRelay.js';
import { StompBroker, type BrokerSettings } from './stompBroker.js';

export interface Realtime {
  broker: StompBroker;
  relay: RealtimeRelay;
}

/**
 * Starts the real-time layer of an API node: the STOMP-over-WebSocket broker on `/ws` (sharing the HTTP server) and
 * the Redis relay that feeds it events from every process. Shutdown order (lifecycle hooks run in reverse): broker
 * closes sessions with 1001 first (clients reconnect to another node and replay what they missed), then the relay
 * unsubscribes, then the HTTP server closes.
 */
export async function startRealtime(
  ctx: AppContext,
  m: Pick<Modules, 'jwt' | 'memberships'> & Partial<Pick<Modules, 'revocations'>>,
  server: Server,
  overrides: Partial<BrokerSettings> = {},
  trustProxy?: (addr: string, hop: number) => boolean,
): Promise<Realtime> {
  const { config } = ctx;
  const subscriber = createRedis(config.redis, 'realtime-sub');
  // Subscriber connections must not time out while idle-waiting for messages.
  subscriber.options.commandTimeout = undefined;

  let relay!: RealtimeRelay;
  const broker = new StompBroker(
    m.jwt,
    m.memberships,
    { replay: (orgId, afterId, filter) => relay.replay(orgId, afterId, filter) },
    {
      allowedOrigins: config.security.corsAllowedOrigins,
      heartbeatMs: config.realtime.heartbeatMs,
      maxSessionsPerUser: config.realtime.maxSessionsPerUser,
      membershipRecheckMs: config.realtime.membershipRecheckMs,
      trustProxy,
      ...(m.revocations ? { isRevoked: m.revocations.isRevoked.bind(m.revocations) } : {}),
      ...(config.rateLimit.enabled
        ? (() => {
            const limiter = new RateLimiter(ctx.redis);
            return { admit: (ip: string) => limiter.tryAcquire(`ws:${ip}`, config.realtime.connectsPerMinute, 60) };
          })()
        : {}),
      ...overrides,
    },
    ctx.metrics,
  );
  relay = new RealtimeRelay(subscriber, ctx.redis, broker, ctx.metrics);
  broker.attach(server);
  await relay.start();

  ctx.lifecycle.onStop('realtime-relay', () => relay.stop());
  ctx.lifecycle.onStop('stomp-broker', () => broker.close());
  ctx.health.register('realtime', async () => ({
    status: 'UP',
    details: { sessions: broker.sessionCount, subscribed: relay.connected },
  }));
  return { broker, relay };
}
