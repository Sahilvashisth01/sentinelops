import type { Redis } from 'ioredis';
import { getLogger } from '../config/logger.js';
import { sha256Hex } from '../common/hashing.js';

const log = getLogger('security');

/**
 * Per-account failed sign-in counter. The per-IP limit on /api/auth/** stops one client from guessing fast;
 * this stops many clients (a botnet) from guessing one account's password. Only failures count and a
 * successful sign-in clears the counter. The e-mail is hashed in the key. Fails open when Redis is down
 * (the per-IP limit and BCrypt cost still apply), and says so in the log.
 */
export class LoginThrottle {
  constructor(
    private readonly redis: Redis,
    private readonly maxFailures: number,
    private readonly windowSeconds: number,
  ) {}

  private key(email: string) {
    return `sentinel:auth:login-failures:${sha256Hex(email.trim().toLowerCase())}`;
  }

  async isLocked(email: string): Promise<boolean> {
    if (this.maxFailures <= 0) return false;
    try {
      const v = await this.redis.get(this.key(email));
      return v !== null && Number(v) >= this.maxFailures;
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Login throttle unavailable, allowing attempt');
      return false;
    }
  }

  async recordFailure(email: string): Promise<void> {
    if (this.maxFailures <= 0) return;
    try {
      await this.redis.eval(
        "local c = redis.call('INCR', KEYS[1]) if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return c",
        1,
        this.key(email),
        String(this.windowSeconds),
      );
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Could not record failed sign-in');
    }
  }

  async clear(email: string): Promise<void> {
    if (this.maxFailures <= 0) return;
    try {
      await this.redis.del(this.key(email));
    } catch (e) {
      log.debug({ err: (e as Error).message }, 'Could not clear failed sign-ins');
    }
  }
}
