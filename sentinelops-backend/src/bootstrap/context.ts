import type { Redis } from 'ioredis';
import type { AppConfig } from '../config/env.js';
import { createPrismaWithPool, type Db } from '../config/prisma.js';
import { createRedis } from '../config/redis.js';
import { CryptoService } from '../common/crypto.js';
import { Lifecycle } from '../common/lifecycle.js';
import { DistributedLock } from '../coordination/distributedLock.js';
import { HealthRegistry } from '../ops/health.js';
import { Metrics } from '../ops/metrics.js';
import { WorkerIdentity } from '../worker/identity.js';
import { CircuitBreakerRegistry } from '../resilience/circuitBreaker.js';

/**
 * Process-wide singletons (the composition root that replaces Spring's application context).
 * Modules receive what they need from here explicitly - no hidden global state.
 */
export interface AppContext {
  config: AppConfig;
  prisma: Db;
  redis: Redis;
  metrics: Metrics;
  health: HealthRegistry;
  lock: DistributedLock;
  crypto: CryptoService;
  identity: WorkerIdentity;
  lifecycle: Lifecycle;
  /** Circuit breakers of the platform's own outbound integrations (per process). */
  breakers: CircuitBreakerRegistry;
}

export function createContext(config: AppConfig): AppContext {
  const { prisma, pool } = createPrismaWithPool(config.database.url, config.database.poolSize);
  const redis = createRedis(config.redis, 'main');
  const metrics = new Metrics(config.role);
  const health = new HealthRegistry();
  const lifecycle = new Lifecycle();

  // Close infrastructure last (shutdown runs hooks in reverse registration order).
  lifecycle.onStop('prisma', async () => {
    await prisma.$disconnect();
    await pool.end().catch(() => undefined);
  });
  metrics.observeDatabase(pool, prisma);
  lifecycle.onStop('redis', async () => {
    try {
      await redis.quit();
    } catch {
      redis.disconnect();
    }
  });

  health.register('db', async () => {
    const rows = await prisma.$queryRaw<{ version: string }[]>`SELECT current_setting('server_version') AS version`;
    return { status: 'UP', details: { database: 'PostgreSQL', version: rows[0]?.version } };
  });
  health.register('redis', async () => {
    const pong = await redis.ping();
    const info = await redis.info('server');
    const version = /redis_version:([^\r\n]+)/.exec(info)?.[1];
    return { status: pong === 'PONG' ? 'UP' : 'DOWN', details: { version } };
  });

  return {
    config,
    prisma,
    redis,
    metrics,
    health,
    lock: new DistributedLock(redis),
    crypto: new CryptoService(config.security.encryptionKey),
    identity: new WorkerIdentity(config.region),
    lifecycle,
    breakers: new CircuitBreakerRegistry(config.circuitBreaker, metrics),
  };
}
