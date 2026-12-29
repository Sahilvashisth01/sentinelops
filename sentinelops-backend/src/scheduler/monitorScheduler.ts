import cron, { type ScheduledTask } from 'node-cron';
import type { AppConfig } from '../config/env.js';
import { getLogger } from '../config/logger.js';
import type { Db } from '../config/prisma.js';
import type { DistributedLock } from '../coordination/distributedLock.js';
import { claimDueMonitors, formatJob } from '../db/primitives.js';
import type { Lifecycle } from '../common/lifecycle.js';
import type { Metrics } from '../ops/metrics.js';
import type { JobQueue } from './jobQueue.js';

const log = getLogger('scheduler');

/**
 * Dispatches due monitoring jobs (port of the Java MonitorScheduler). Runs in API processes. PostgreSQL decides what
 * is due (durable; FOR UPDATE SKIP LOCKED so several schedulers never double-claim); Redis carries the work to
 * workers. The Redis lock only avoids pointless contention between scheduler instances.
 */
export class MonitorScheduler {
  private reaper: ScheduledTask | null = null;

  constructor(
    private readonly prisma: Db,
    private readonly queue: JobQueue,
    private readonly locks: DistributedLock,
    private readonly config: AppConfig['monitoring'],
    private readonly metrics?: Metrics,
  ) {}

  /** Starts the dispatch loop (fixed delay = SCHEDULER_TICK_MS) and the dead-worker reaper (every 15 s, node-cron). */
  start(lifecycle: Lifecycle): void {
    lifecycle.loop('scheduler', this.config.schedulerTickMs, () => this.tick(), 2000);
    this.reaper = cron.schedule('*/15 * * * * *', () => void this.reapDeadWorkers(), { name: 'reaper', noOverlap: true });
    lifecycle.onStop('reaper', () => {
      void this.reaper?.stop();
    });
  }

  async tick(): Promise<void> {
    const token = await this.locks.tryLock('scheduler', 10_000).catch(() => null);
    if (token === null) return;
    try {
      await this.dispatchDue();
    } catch (e) {
      log.error({ err: e }, 'Scheduler tick failed');
    } finally {
      await this.locks.unlock('scheduler', token).catch(() => undefined);
    }
    this.queue.pendingSize().then((n) => this.metrics?.jobsPending.set(n), () => this.metrics?.jobsPending.set(-1));
  }

  /** Claims due monitors and enqueues one job per (monitor, scheduled slot). Returns the number enqueued. */
  async dispatchDue(now = new Date()): Promise<number> {
    const claimed = await claimDueMonitors(this.prisma, now, this.config.dispatchBatchSize);
    if (claimed.length === 0) return 0;
    let enqueued = 0;
    const dedupTtl = this.config.jobLeaseSeconds * 5;
    for (const job of claimed) {
      if (await this.queue.enqueue(formatJob(job), dedupTtl)) enqueued++;
    }
    this.metrics?.jobsDispatched.inc(enqueued);
    return enqueued;
  }

  /** Re-queues jobs held by workers whose heartbeat expired (crash / kill -9 / network partition). */
  async reapDeadWorkers(): Promise<number> {
    const token = await this.locks.tryLock('reaper', 30_000).catch(() => null);
    if (token === null) return 0;
    let total = 0;
    try {
      for (const worker of await this.queue.registeredWorkers()) {
        if (!(await this.queue.isAlive(worker))) {
          const n = await this.queue.recover(worker);
          if (n > 0) log.warn({ worker, jobs: n }, 'Recovered in-flight jobs from dead worker');
          this.metrics?.jobsRecovered.inc(n);
          total += n;
        }
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Reaper failed');
    } finally {
      await this.locks.unlock('reaper', token).catch(() => undefined);
    }
    return total;
  }
}
