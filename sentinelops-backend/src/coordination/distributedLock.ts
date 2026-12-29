import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { getLogger } from '../config/logger.js';

const log = getLogger('lock');

const UNLOCK_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

/**
 * Redis lease lock (SET key token NX PX ttl; release via compare-and-delete). Best-effort mutual exclusion used
 * to reduce duplicate work; correctness never depends on it alone - every protected operation is also idempotent
 * or guarded by database constraints / row locks. While Redis is unavailable no lock is granted.
 */
export class DistributedLock {
  constructor(private readonly redis: Redis) {}

  async tryLock(name: string, ttlMs: number): Promise<string | null> {
    const token = randomUUID();
    try {
      const ok = await this.redis.set(key(name), token, 'PX', ttlMs, 'NX');
      return ok === 'OK' ? token : null;
    } catch (e) {
      log.warn({ lock: name, err: (e as Error).message }, 'Redis unavailable for lock');
      return null;
    }
  }

  /**
   * Like {@link tryLock}, but tells "held by someone else" apart from "Redis unavailable", for callers that have a
   * database-level guard and may proceed without Redis.
   */
  async acquire(name: string, ttlMs: number): Promise<{ token: string } | 'held' | 'unavailable'> {
    const token = randomUUID();
    try {
      const ok = await this.redis.set(key(name), token, 'PX', ttlMs, 'NX');
      return ok === 'OK' ? { token } : 'held';
    } catch (e) {
      log.warn({ lock: name, err: (e as Error).message }, 'Redis unavailable for lock');
      return 'unavailable';
    }
  }

  async unlock(name: string, token: string): Promise<void> {
    try {
      await this.redis.eval(UNLOCK_SCRIPT, 1, key(name), token);
    } catch (e) {
      log.warn({ lock: name, err: (e as Error).message }, 'Could not release lock');
    }
  }

  /** Runs `fn` only if the lock is acquired; returns undefined otherwise. */
  async withLock<T>(name: string, ttlMs: number, fn: () => Promise<T>): Promise<T | undefined> {
    const token = await this.tryLock(name, ttlMs);
    if (!token) return undefined;
    try {
      return await fn();
    } finally {
      await this.unlock(name, token);
    }
  }
}

function key(name: string): string {
  return `sentinel:lock:${name}`;
}
