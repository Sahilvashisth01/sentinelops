import type { AppConfig } from '../config/env.js';
import { getLogger } from '../config/logger.js';
import type { Db } from '../config/prisma.js';
import type { DistributedLock } from '../coordination/distributedLock.js';
import { executionIdFor, parseJob } from '../db/primitives.js';
import type { CheckRunner } from '../monitoring/checkRunner.js';
import type { DetectionEngine } from '../monitoring/detectionEngine.js';
import type { Metrics } from '../ops/metrics.js';
import type { JobQueue } from '../scheduler/jobQueue.js';
import type { WorkerIdentity } from './identity.js';

const log = getLogger('worker');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type JobOutcome = 'done' | 'duplicate' | 'skipped-inactive' | 'skipped-stale' | 'skipped-inflight' | 'requeued-bulkhead' | 'error';

/**
 * Monitoring worker (port of the Java MonitoringWorker). A dispatcher loop pulls a job from Redis only when an
 * execution slot is free, so at most MAX_CONCURRENT_CHECKS checks are in flight (bounded concurrency on the event
 * loop, never one timer or thread per monitor). A per-host bulkhead keeps one slow target from occupying every slot;
 * checks themselves are bounded by hard timeouts. A failing job is logged and left for recovery: it never stops
 * the loop or the process.
 */
export class MonitoringWorker {
  private running = false;
  private loopDone: Promise<void> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly hostBulkheads = new Map<string, number>();
  private readonly abort = new AbortController();
  private slotFreed: (() => void) | null = null;
  lastHeartbeat: Date | null = null;

  constructor(
    private readonly prisma: Db,
    private readonly queue: JobQueue,
    private readonly runner: CheckRunner,
    private readonly detection: DetectionEngine,
    private readonly locks: DistributedLock,
    private readonly identity: WorkerIdentity,
    private readonly config: AppConfig['monitoring'],
    private readonly metrics?: Metrics,
  ) {}

  get isRunning(): boolean {
    return this.running;
  }

  get activeChecks(): number {
    return this.inFlight.size;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.beat();
    this.heartbeatTimer = setInterval(() => void this.beat(), 5000);
    this.heartbeatTimer.unref();
    this.loopDone = this.loop();
    log.info({ worker: this.identity.id, maxConcurrent: this.config.maxConcurrentChecks }, 'Monitoring worker started');
  }

  private async beat(): Promise<void> {
    try {
      await this.queue.heartbeat(this.identity.id, 30);
      this.lastHeartbeat = new Date();
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Heartbeat failed');
    }
  }

  private async waitForSlot(): Promise<void> {
    while (this.running && this.inFlight.size >= this.config.maxConcurrentChecks) {
      await Promise.race([new Promise<void>((r) => (this.slotFreed = r)), sleep(1000)]);
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      await this.waitForSlot();
      if (!this.running) break;
      let job: string | null;
      try {
        job = await this.queue.take(this.identity.id, 1);
      } catch (e) {
        if (!this.running) break;
        log.warn({ err: (e as Error).message }, 'Queue unavailable');
        await sleep(2000);
        continue;
      }
      if (job === null) continue;
      if (!this.running) {
        // Taken while stopping: it is in our processing list and is returned to pending by stop().
        break;
      }
      const p: Promise<void> = this.process(job)
        .then(() => undefined)
        .catch((e: unknown) => log.error({ err: e, job }, 'Job failed unexpectedly; it stays in the processing list for recovery'))
        .finally(() => {
          this.inFlight.delete(p);
          this.metrics?.activeChecks.set(this.inFlight.size);
          this.slotFreed?.();
        });
      this.inFlight.add(p);
      this.metrics?.activeChecks.set(this.inFlight.size);
    }
  }

  /** Executes one job: "monitorId|scheduledEpochSecond". */
  async process(job: string): Promise<JobOutcome> {
    const parsed = parseJob(job);
    const monitor = await this.prisma.monitor.findUnique({ where: { id: parsed.monitorId } });
    if (!monitor || !monitor.active) {
      await this.queue.ack(this.identity.id, job);
      return 'skipped-inactive';
    }
    const ageSeconds = Math.floor(Date.now() / 1000) - parsed.slot;
    if (ageSeconds > monitor.checkIntervalSeconds * 2 + 60) {
      log.info({ job, ageSeconds }, 'Skipping stale job');
      this.metrics?.jobsStale.inc();
      await this.queue.ack(this.identity.id, job);
      return 'skipped-stale';
    }
    const host = hostOf(monitor.url);
    const used = this.hostBulkheads.get(host) ?? 0;
    if (used >= this.config.maxConcurrentPerHost) {
      this.metrics?.bulkheadRejected.inc();
      await this.queue.requeue(this.identity.id, job);
      await sleep(200);
      return 'requeued-bulkhead';
    }
    this.hostBulkheads.set(host, used + 1);
    const inflightKey = `inflight:${monitor.id}`;
    const token = await this.locks.tryLock(inflightKey, monitor.timeoutMs * (monitor.retryCount + 1) + 15_000);
    try {
      if (token === null) {
        await this.queue.ack(this.identity.id, job); // same monitor already executing elsewhere; this slot is skipped
        return 'skipped-inflight';
      }
      const executed = await this.runner.run(monitor, this.abort.signal);
      const applied = await this.detection.recordScheduledCheck(monitor.id, executionIdFor(parsed), this.identity.id, executed);
      await this.queue.ack(this.identity.id, job);
      return applied ? 'done' : 'duplicate';
    } finally {
      const n = (this.hostBulkheads.get(host) ?? 1) - 1;
      if (n <= 0) this.hostBulkheads.delete(host);
      else this.hostBulkheads.set(host, n);
      if (token !== null) await this.locks.unlock(inflightKey, token).catch(() => undefined);
    }
  }

  /** Graceful shutdown: stop taking jobs, let running checks finish, return unfinished jobs to the queue. */
  async stop(drainMs = 25_000): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.slotFreed?.();
    log.info({ worker: this.identity.id, active: this.inFlight.size }, 'Monitoring worker draining');
    await Promise.race([this.loopDone, sleep(3000)]);
    const drained = await Promise.race([Promise.all([...this.inFlight]).then(() => true), sleep(drainMs).then(() => false)]);
    if (!drained) {
      log.warn({ active: this.inFlight.size }, 'Checks still running after drain timeout; aborting retries');
      this.abort.abort();
    }
    try {
      const returned = await this.queue.recover(this.identity.id);
      if (returned > 0) log.info({ returned }, 'Returned unfinished jobs to the queue');
      await this.queue.deregister(this.identity.id);
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Could not deregister worker');
    }
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase() || url;
  } catch {
    return url;
  }
}
