import { availableParallelism } from 'node:os';
import bcrypt from 'bcrypt';

/** Default number of BCrypt operations allowed to run at once (see {@link PasswordHasher}). */
export function defaultHashConcurrency(): number {
  const pool = Number(process.env.UV_THREADPOOL_SIZE) || 4;
  return Math.max(1, Math.min(availableParallelism() - 1, pool - 2));
}

/**
 * BCrypt with cost 12 (same as the former Spring BCryptPasswordEncoder; existing $2a$ hashes keep working).
 *
 * Uses the native `bcrypt` binding, which hashes on libuv's thread pool: the pure-JS implementation used before
 * Phase 9 ran each ~250 ms hash on the event loop, so a burst of sign-ins stalled every other request. The thread
 * pool is shared with DNS lookups (new PostgreSQL connections, SSRF checks), so at most
 * {@link defaultHashConcurrency} hashes run at once: a sign-in burst queues here instead of starving them.
 */
export class PasswordHasher {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly cost = 12,
    private readonly concurrency = defaultHashConcurrency(),
  ) {}

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  hash(raw: string): Promise<string> {
    return this.limited(() => bcrypt.hash(raw, this.cost));
  }

  async matches(raw: string, hash: string): Promise<boolean> {
    try {
      return await this.limited(() => bcrypt.compare(raw, hash));
    } catch {
      return false;
    }
  }
}
