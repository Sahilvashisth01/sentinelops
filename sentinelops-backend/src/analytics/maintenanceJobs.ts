import type { Lifecycle } from '../common/lifecycle.js';
import { getLogger } from '../config/logger.js';
import type { Db } from '../config/prisma.js';
import type { DistributedLock } from '../coordination/distributedLock.js';
import type { AnalyticsQueries } from './queries.js';

const log = getLogger('maintenance-jobs');
const BATCH = 5000;

/**
 * Hourly-rollup refresh and data retention (port of the Java MaintenanceJobs, API role). Each job is guarded by a
 * Redis lock so only one API node does the work; both jobs are idempotent, so a duplicate run (e.g. while Redis is
 * unavailable and no lock can be taken, the job is skipped) is harmless.
 */
export class MaintenanceJobs {
  private readonly timers: NodeJS.Timeout[] = [];
  private stopped = false;
  private readonly running = new Set<Promise<unknown>>();

  constructor(
    private readonly prisma: Db,
    private readonly queries: AnalyticsQueries,
    private readonly locks: DistributedLock,
  ) {}

  /** Recomputes the rollup buckets of the last two hours. */
  async refreshRollups(): Promise<number | undefined> {
    return this.locks.withLock('job:rollups', 5 * 60_000, async () => {
      const n = await this.queries.refreshRollups(new Date(Date.now() - 2 * 3600_000));
      log.debug({ buckets: n }, 'Refreshed rollup buckets');
      return n;
    });
  }

  /**
   * Deletes raw checks older than each organization's retention (default 30 days) in batches of 5000, so large purges
   * never hold long locks, and refresh tokens that expired more than a day ago. Rollups and incidents are kept, so
   * long-range analytics and incident history survive raw-data retention.
   */
  async applyRetention(): Promise<{ checks: number; tokens: number } | undefined> {
    return this.locks.withLock('job:retention', 30 * 60_000, async () => {
      let checks = 0;
      const orgs = await this.prisma.organization.findMany({ select: { id: true, checkRetentionDays: true } });
      for (const org of orgs) {
        const cutoff = new Date(Date.now() - org.checkRetentionDays * 86_400_000);
        let n: number;
        do {
          n = await this.prisma.$executeRaw`
            DELETE FROM monitor_checks WHERE id IN (
              SELECT id FROM monitor_checks WHERE organization_id = ${org.id}::uuid AND started_at < ${cutoff} LIMIT ${BATCH})`;
          checks += n;
        } while (n === BATCH && !this.stopped);
      }
      const tokens = (await this.prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 86_400_000) } } })).count;
      if (checks > 0 || tokens > 0) log.info({ checks, tokens }, 'Retention removed expired data');
      return { checks, tokens };
    });
  }

  start(lifecycle: Lifecycle, rollupIntervalMs: number, cleanupIntervalMs: number): void {
    this.every(10_000, rollupIntervalMs, 'rollups', () => this.refreshRollups());
    this.every(60_000, cleanupIntervalMs, 'retention', () => this.applyRetention());
    lifecycle.onStop('maintenance-jobs', async () => {
      this.stopped = true;
      for (const t of this.timers) clearTimeout(t);
      await Promise.allSettled([...this.running]);
    });
  }

  /** Fixed-delay scheduling (like Spring's @Scheduled(fixedDelay, initialDelay)): runs never overlap. */
  private every(initialDelayMs: number, delayMs: number, name: string, job: () => Promise<unknown>) {
    const run = async () => {
      if (this.stopped) return;
      const p = job().catch((err: unknown) => log.error({ err, job: name }, 'Maintenance job failed'));
      this.running.add(p);
      await p;
      this.running.delete(p);
      if (!this.stopped) this.schedule(run, delayMs);
    };
    this.schedule(run, initialDelayMs);
  }

  private schedule(fn: () => Promise<void>, ms: number) {
    const t = setTimeout(() => void fn(), ms);
    t.unref();
    this.timers.push(t);
    if (this.timers.length > 16) this.timers.splice(0, this.timers.length - 16);
  }
}
