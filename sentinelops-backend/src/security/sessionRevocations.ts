import type { Redis } from 'ioredis';
import { getLogger } from '../config/logger.js';

const log = getLogger('security');

/**
 * "Tokens issued before T are no longer valid" marker per user, so short-lived JWT access tokens stop working
 * immediately after logout, password change, password reset or refresh-token reuse (instead of living out
 * their remaining TTL). The marker only needs to outlive the longest access token, so it expires with it.
 *
 * Redis is a cache here, not the source of truth: refresh tokens (PostgreSQL) are revoked in the same
 * operation, so if Redis is unavailable the access token still dies at its normal expiry. Lookups fail open
 * for the same reason; the failure is logged.
 */
export class SessionRevocations {
  constructor(
    private readonly redis: Redis,
    private readonly accessTtlSeconds: number,
  ) {}

  private key(userId: string) {
    return `sentinel:auth:revoked-before:${userId}`;
  }

  /** Invalidates every access token of the user issued before now. */
  async revokeAll(userId: string, now = Date.now()): Promise<void> {
    const before = now;
    try {
      // Keep the newest marker if two revocations race.
      await this.redis.eval(
        "local c = tonumber(redis.call('GET', KEYS[1]) or '0') if tonumber(ARGV[1]) > c then redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) end return 1",
        1,
        this.key(userId),
        String(before),
        String(this.accessTtlSeconds + 60),
      );
    } catch (e) {
      log.warn({ err: (e as Error).message, userId }, 'Could not record access-token revocation; tokens expire at their normal TTL');
    }
  }

  /** True when a token issued at `issuedAtMs` (epoch ms) has been revoked. */
  async isRevoked(userId: string, issuedAtMs: number): Promise<boolean> {
    try {
      const v = await this.redis.get(this.key(userId));
      return v !== null && issuedAtMs < Number(v);
    } catch (e) {
      log.debug({ err: (e as Error).message }, 'Revocation lookup failed; allowing token');
      return false;
    }
  }
}
