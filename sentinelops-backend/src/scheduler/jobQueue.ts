import type { Redis } from 'ioredis';

export const PENDING = 'sentinel:jobs:pending';
export const PROCESSING_PREFIX = 'sentinel:jobs:processing:';
export const WORKERS = 'sentinel:workers';
export const DEDUP_PREFIX = 'sentinel:jobs:dedup:';

/**
 * Reliable Redis work queue for monitoring jobs (same keys and semantics as the Java JobQueue):
 *  - pending: `sentinel:jobs:pending` (LIST);
 *  - per-worker processing list `sentinel:jobs:processing:<workerId>`: jobs are moved there atomically with BLMOVE,
 *    so a crashed worker's in-flight jobs can be recovered by the reaper;
 *  - enqueue dedup marker `sentinel:jobs:dedup:<job>` (SET NX EX);
 *  - worker heartbeat `sentinel:workers:<workerId>` (TTL key) + `sentinel:workers` (SET).
 * Delivery is at-least-once; result persistence is idempotent on the job's execution id.
 *
 * `blocking` must be a dedicated connection: BLMOVE blocks the connection it runs on.
 */
export class JobQueue {
  constructor(
    private readonly redis: Redis,
    private readonly blocking: Redis = redis,
  ) {}

  /** @returns true if enqueued, false if this exact job was already enqueued recently. */
  async enqueue(job: string, dedupTtlSeconds: number): Promise<boolean> {
    const fresh = await this.redis.set(DEDUP_PREFIX + job, '1', 'EX', dedupTtlSeconds, 'NX');
    if (fresh !== 'OK') return false;
    await this.redis.lpush(PENDING, job);
    return true;
  }

  /** Atomically moves the oldest pending job to this worker's processing list, waiting up to `waitSeconds`. */
  take(workerId: string, waitSeconds: number): Promise<string | null> {
    return this.blocking.blmove(PENDING, PROCESSING_PREFIX + workerId, 'RIGHT', 'LEFT', waitSeconds);
  }

  async ack(workerId: string, job: string): Promise<void> {
    await this.redis.lrem(PROCESSING_PREFIX + workerId, 1, job);
  }

  /** Puts a job back at the head of the queue (e.g. per-host bulkhead full). */
  async requeue(workerId: string, job: string): Promise<void> {
    await this.redis.multi().rpush(PENDING, job).lrem(PROCESSING_PREFIX + workerId, 1, job).exec();
  }

  pendingSize(): Promise<number> {
    return this.redis.llen(PENDING);
  }

  async heartbeat(workerId: string, ttlSeconds: number): Promise<void> {
    await this.redis.multi().set(`${WORKERS}:${workerId}`, String(Date.now()), 'EX', ttlSeconds).sadd(WORKERS, workerId).exec();
  }

  async deregister(workerId: string): Promise<void> {
    await this.redis.multi().del(`${WORKERS}:${workerId}`).srem(WORKERS, workerId).exec();
  }

  registeredWorkers(): Promise<string[]> {
    return this.redis.smembers(WORKERS);
  }

  async isAlive(workerId: string): Promise<boolean> {
    return (await this.redis.exists(`${WORKERS}:${workerId}`)) === 1;
  }

  /** Moves all jobs of a dead (or stopping) worker back to pending and forgets the worker. Returns number recovered. */
  async recover(deadWorkerId: string): Promise<number> {
    let n = 0;
    const key = PROCESSING_PREFIX + deadWorkerId;
    while ((await this.redis.lmove(key, PENDING, 'RIGHT', 'LEFT')) !== null) n++;
    await this.redis.srem(WORKERS, deadWorkerId);
    return n;
  }

  processing(workerId: string): Promise<string[]> {
    return this.redis.lrange(PROCESSING_PREFIX + workerId, 0, -1);
  }
}
