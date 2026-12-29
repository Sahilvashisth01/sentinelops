import type { Redis } from 'ioredis';
import type { RequestHandler } from 'express';
import type { AppConfig } from '../config/env.js';
import { getLogger } from '../config/logger.js';
import { label } from './principal.js';

const log = getLogger('rate-limit');

const SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c
`;

/**
 * Fixed-window rate limiter backed by Redis (atomic INCR + EXPIRE via Lua) so limits hold across all API
 * instances. Fails open when Redis is unavailable (graceful degradation), and logs it.
 */
export class RateLimiter {
  constructor(private readonly redis: Redis) {}

  async tryAcquire(bucket: string, limit: number, windowSeconds: number): Promise<boolean> {
    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const key = `sentinel:rl:${bucket}:${window}`;
    try {
      const count = (await this.redis.eval(SCRIPT, 1, key, String(windowSeconds + 1))) as number | null;
      return count === null || count <= limit;
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Rate limiter unavailable, allowing request');
      return true;
    }
  }
}

const TEST_PATH = /^\/api\/monitors\/[^/]+\/test$|^\/api\/monitors\/test$/;
const LIMITED = '{"status":429,"code":"RATE_LIMITED","message":"Too many requests, slow down"}';

/** Per-IP limits for authentication and public endpoints, per-principal limits for the rest of the API. */
export function rateLimit(limiter: RateLimiter, config: AppConfig['rateLimit']): RequestHandler {
  return async (req, res, next) => {
    if (!config.enabled || !req.path.startsWith('/api/')) return next();
    const ip = req.ip ?? 'unknown';
    let allowed: boolean;
    if (req.path.startsWith('/api/auth/')) {
      allowed = await limiter.tryAcquire(`auth:${ip}`, config.authPerMinute, 60);
    } else if (req.path.startsWith('/api/public/')) {
      allowed = await limiter.tryAcquire(`public:${ip}`, config.apiPerMinute, 60);
    } else {
      // User id (not e-mail) in the key: no personal data in Redis key names.
      const who = req.auth ? (req.auth.userId ? `user:${req.auth.userId}` : label(req.auth)) : `ip:${ip}`;
      allowed = await limiter.tryAcquire(`api:${who}`, config.apiPerMinute, 60);
      if (allowed && TEST_PATH.test(req.path)) {
        allowed = await limiter.tryAcquire(`test:${who}`, config.testCheckPerMinute, 60);
      }
    }
    if (!allowed) {
      res.status(429).set('Retry-After', '60').type('application/json').send(LIMITED);
      return;
    }
    next();
  };
}
