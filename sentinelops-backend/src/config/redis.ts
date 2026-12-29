import { Redis } from 'ioredis';
import { getLogger } from './logger.js';

const log = getLogger('redis');

export interface RedisSettings {
  host: string;
  port: number;
  password?: string;
  db: number;
}

/**
 * Creates an ioredis connection. Commands fail fast while Redis is unreachable (no unbounded offline queue),
 * so callers can degrade gracefully - PostgreSQL remains the source of truth.
 */
export function createRedis(s: RedisSettings, name = 'main'): Redis {
  const client = new Redis({
    host: s.host,
    port: s.port,
    password: s.password,
    db: s.db,
    connectionName: `sentinelops-${name}`,
    connectTimeout: 2000,
    commandTimeout: 2000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    lazyConnect: false,
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });
  let healthy = true;
  client.on('error', (err) => {
    if (healthy) log.warn({ err: err.message, connection: name }, 'Redis connection error');
    healthy = false;
  });
  client.on('ready', () => {
    if (!healthy) log.info({ connection: name }, 'Redis connection restored');
    healthy = true;
  });
  return client;
}

/** A connection for blocking commands (BLMOVE) must not time out like ordinary commands. */
export function createBlockingRedis(s: RedisSettings, name: string): Redis {
  const client = createRedis(s, name);
  client.options.commandTimeout = undefined;
  return client;
}
