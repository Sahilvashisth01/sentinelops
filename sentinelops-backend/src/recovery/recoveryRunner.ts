import { randomUUID } from 'node:crypto';
import type { CryptoService } from '../common/crypto.js';
import type { Lifecycle } from '../common/lifecycle.js';
import { getLogger } from '../config/logger.js';
import type { Db } from '../config/prisma.js';
import type { Monitor, RecoveryExecution, RecoveryPolicy } from '../generated/prisma/client.js';
import type { DistributedLock } from '../coordination/distributedLock.js';
import { insertCheckIfAbsent } from '../db/primitives.js';
import type { RecoveryExecutionStatus } from '../db/enums.js';
import type { IncidentEngine } from '../incident/incidentLifecycle.js';
import { isActive } from '../incident/incidentService.js';
import { isFailure } from '../monitoring/checkEvaluator.js';
import type { CheckRunner, ExecutedCheck } from '../monitoring/checkRunner.js';
import { toCheckRow, type DetectionEngine } from '../monitoring/detectionEngine.js';
import { classify } from '../monitoring/failure.js';
import type { SafeHttpClient } from '../monitoring/safeHttpClient.js';
import { hmac } from '../notification/channelSenders.js';
import type { Metrics } from '../ops/metrics.js';
import type { EventPublisher } from '../realtime/eventPublisher.js';
import type { CircuitBreakerRegistry } from '../resilience/circuitBreaker.js';
import { actionList, backoffSecondsForAttempt } from './recoveryService.js';

const log = getLogger('recovery');

export interface RecoveryRunnerOptions {
  /** Executions run concurrently by this process (Java: pool of max 4). */
  capacity: number;
  /** Lease of a claimed execution; a crashed worker's execution is re-claimed after it expires. */
  leaseSeconds: number;
  pollIntervalMs: number;
  /** Pause between consecutive verification checks. */
  verificationSpacingMs: number;
}

export const DEFAULT_RECOVERY_OPTIONS: RecoveryRunnerOptions = { capacity: 4, leaseSeconds: 600, pollIntervalMs: 1000, verificationSpacingMs: 1000 };

const nz = (s: string | null | undefined) => s ?? '';
const cut = (s: string, n: number) => (s.length > n ? s.substring(0, n) : s);

/**
 * Executes recovery attempts (port of the Java RecoveryRunner, worker role). Each attempt runs the policy's
 * allowlisted actions (RETRY_HEALTH_CHECK, WEBHOOK, NOTIFY_TEAM - never arbitrary commands), then, after the
 * verification delay, verification health checks. Failed attempts are retried with exponential backoff and ±20 %
 * jitter up to maxAttempts, then escalated (or marked FAILED).
 *
 * Separation of concerns: monitoring retries live in the CheckRunner; recovery actions and verification live here
 * and are recorded as recovery steps and VERIFICATION checks, never as scheduled checks.
 *
 * Duplicate prevention: executions are claimed in PostgreSQL (FOR UPDATE SKIP LOCKED + a lease; at-least-once after
 * crashes) with a partial unique index allowing one active execution per incident, plus a Redis lock per incident
 * while an attempt runs. Non-idempotent webhooks run at most once per incident: the attempt counter is persisted
 * before any action, so an attempt that is replayed after a crash counts as a new attempt and skips them.
 */
export class RecoveryRunner {
  private readonly inFlight = new Map<string, Promise<void>>();
  private loop: Promise<void> | null = null;
  private stopped = false;
  /** The last poll filled every free slot (more work is probably due). */
  private saturated = false;
  private readonly abort = new AbortController();
  private readonly wakers = new Set<() => void>();

  constructor(
    private readonly prisma: Db,
    private readonly incidents: IncidentEngine,
    private readonly detection: DetectionEngine,
    private readonly checkRunner: CheckRunner,
    private readonly http: SafeHttpClient,
    private readonly crypto: CryptoService,
    private readonly breakers: CircuitBreakerRegistry,
    private readonly locks: DistributedLock,
    private readonly events: EventPublisher,
    private readonly workerId: string,
    private readonly options: RecoveryRunnerOptions = DEFAULT_RECOVERY_OPTIONS,
    private readonly metrics?: Metrics,
  ) {}

  get activeExecutions(): number {
    return this.inFlight.size;
  }

  /** Resolves once every attempt started so far has finished (tests, shutdown). */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()]);
  }

  // ================================================================== polling

  /** Claims due executions (SCHEDULED and due, or RUNNING with an expired lease) and runs them in the background. */
  async poll(): Promise<number> {
    const capacity = this.options.capacity - this.inFlight.size;
    if (capacity <= 0 || this.stopped) {
      this.saturated = capacity <= 0;
      return 0;
    }
    let claimed: string[];
    try {
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        UPDATE recovery_executions SET status = 'RUNNING', lease_until = now() + make_interval(secs => ${this.options.leaseSeconds})
         WHERE id IN (
            SELECT id FROM recovery_executions
             WHERE (status = 'SCHEDULED' AND next_run_at <= now())
                OR (status = 'RUNNING' AND lease_until < now())
             ORDER BY next_run_at LIMIT ${capacity} FOR UPDATE SKIP LOCKED)
        RETURNING id::text AS id`;
      claimed = rows.map((r) => r.id);
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'Recovery claim failed');
      return 0;
    }
    for (const id of claimed) {
      // Our own attempt outlived its lease and we re-claimed it: the claim just renewed the lease; never run twice.
      if (this.inFlight.has(id)) continue;
      const run = this.runAttempt(id)
        .catch((err: unknown) => {
          this.metrics?.errors.inc({ component: 'recovery' });
          log.error({ err, executionId: id }, 'Recovery execution crashed; it will be retried after its lease expires');
        })
        .finally(() => {
          this.inFlight.delete(id);
          // The last claim filled every slot, so more may be due: poll now instead of after the poll interval
          // (Phase 9: 200 simultaneous recoveries advanced only `capacity` steps per second).
          if (this.saturated) for (const wake of [...this.wakers]) wake();
        });
      this.inFlight.set(id, run);
    }
    this.saturated = claimed.length >= capacity;
    return claimed.length;
  }

  start(lifecycle: Lifecycle): void {
    const loop = async () => {
      await this.idle(4000);
      while (!this.stopped) {
        await this.poll();
        await this.idle(this.options.pollIntervalMs);
      }
    };
    this.loop = loop();
    lifecycle.onStop('recovery-runner', () => this.stop());
  }

  /** Stops claiming, then waits (bounded) for running attempts; unfinished ones resume elsewhere after their lease. */
  async stop(drainMs = 20_000): Promise<void> {
    this.stopped = true;
    for (const wake of this.wakers) wake(); // end the poll loop's sleep now
    const drained = Promise.allSettled([...this.inFlight.values()]);
    const timedOut = await Promise.race([drained.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), drainMs).unref())]);
    if (timedOut) {
      log.warn({ remaining: this.inFlight.size }, 'Recovery attempts still running at shutdown; they will be re-claimed after their lease');
      this.abort.abort();
    }
    await this.loop;
  }

  // ================================================================== one phase of an execution

  /** Runs one phase (actions or verification) of a claimed execution. Public for tests. */
  async runAttempt(executionId: string): Promise<void> {
    const exec = await this.prisma.recoveryExecution.findUnique({ where: { id: executionId } });
    if (!exec || exec.status !== 'RUNNING') return;
    const lockName = `recovery:${exec.incidentId}`;
    const lock = await this.locks.acquire(lockName, this.options.leaseSeconds * 1000);
    if (lock === 'held') {
      log.info({ incidentId: exec.incidentId }, 'Recovery for this incident is already running elsewhere');
      // Hand the claim back (only if still ours to hand back) instead of parking it until the lease expires.
      await this.prisma.recoveryExecution.updateMany({
        where: { id: exec.id, status: 'RUNNING' },
        data: { status: 'SCHEDULED', nextRunAt: new Date(Date.now() + 5000), leaseUntil: null },
      });
      return;
    }
    if (lock === 'unavailable') {
      // PostgreSQL remains the guard: the execution is exclusively claimed (SKIP LOCKED + lease) by this process.
      log.warn({ executionId }, 'Redis unavailable; continuing recovery under the database lease');
    }
    try {
      const [incident, monitor, policy] = await Promise.all([
        this.prisma.incident.findUnique({ where: { id: exec.incidentId } }),
        this.prisma.monitor.findUnique({ where: { id: exec.monitorId } }),
        exec.policyId === null ? null : this.prisma.recoveryPolicy.findUnique({ where: { id: exec.policyId } }),
      ]);
      if (!incident || !monitor || !policy || !isActive(incident.status)) {
        await this.finish(exec, 'CANCELLED', 'Incident already resolved or configuration removed', null);
        return;
      }
      if (exec.phase === 'ACTION') await this.runActions(exec, policy, monitor);
      else await this.verify(exec, policy, monitor);
    } finally {
      if (typeof lock === 'object') await this.locks.unlock(lockName, lock.token);
    }
  }

  private async runActions(exec: RecoveryExecution, policy: RecoveryPolicy, monitor: Monitor) {
    const attempt = exec.attempt + 1;
    if (attempt > exec.maxAttempts) {
      // Only reachable when a worker died after starting the last attempt: do not exceed the configured budget.
      await this.giveUp(exec, policy, `Recovery failed after ${exec.attempt} attempts: last attempt was interrupted`);
      return;
    }
    const first = attempt === 1;
    // Persist the attempt before acting (see class comment: crash replays never repeat non-idempotent actions).
    await this.prisma.recoveryExecution.update({
      where: { id: exec.id },
      data: { attempt, ...(exec.startedAt === null ? { startedAt: new Date() } : {}), updatedAt: new Date() },
    });
    exec.attempt = attempt;
    if (first) {
      await this.incidents.recordRecovery(
        exec.incidentId,
        policy.actions,
        'IN_PROGRESS',
        `Automated recovery started (policy '${policy.name}', attempt 1/${exec.maxAttempts})`,
      );
      this.events.publish('RECOVERY_STARTED', exec.organizationId, { executionId: exec.id, incidentId: exec.incidentId, monitorId: exec.monitorId });
    } else {
      await this.incidents.addSystemEvent(exec.incidentId, 'RECOVERY', `Recovery attempt ${attempt}/${exec.maxAttempts} started`);
    }
    let healthyAlready = false;
    for (const action of actionList(policy)) {
      const t0 = performance.now();
      switch (action) {
        case 'RETRY_HEALTH_CHECK': {
          const result = await this.check(monitor, policy);
          const ok = !isFailure(result.outcome);
          await this.step(
            exec,
            attempt,
            action,
            ok ? 'SUCCEEDED' : 'FAILED',
            ok ? `Health check passed (HTTP ${result.outcome.httpStatus})` : `Health check failed: ${result.outcome.failureType} ${nz(result.outcome.message)}`,
            t0,
          );
          if (ok) healthyAlready = true;
          break;
        }
        case 'WEBHOOK':
          if (healthyAlready) await this.step(exec, attempt, action, 'SKIPPED', 'Service already healthy; webhook not needed', t0);
          else if (attempt > 1 && !policy.webhookIdempotent) {
            await this.step(exec, attempt, action, 'SKIPPED', 'Webhook is not marked idempotent; it is executed only once per incident', t0);
          } else await this.callWebhook(exec, policy, monitor, attempt);
          break;
        case 'NOTIFY_TEAM':
          if (first) {
            await this.incidents.notify(exec.incidentId, 'RECOVERY_STARTED', `Policy '${policy.name}' is executing: ${policy.actions}`);
            await this.step(exec, attempt, action, 'SUCCEEDED', 'Team notified through configured alert channels', t0);
          } else {
            await this.step(exec, attempt, action, 'SKIPPED', 'Team already notified', t0);
          }
          break;
      }
    }
    await this.prisma.recoveryExecution.update({
      where: { id: exec.id },
      data: {
        phase: 'VERIFY',
        status: 'SCHEDULED',
        nextRunAt: new Date(Date.now() + policy.verificationDelaySeconds * 1000),
        leaseUntil: null,
        updatedAt: new Date(),
      },
    });
    this.events.publish('RECOVERY_UPDATED', exec.organizationId, { executionId: exec.id, incidentId: exec.incidentId, status: 'SCHEDULED', phase: 'VERIFY' });
  }

  private async verify(exec: RecoveryExecution, policy: RecoveryPolicy, monitor: Monitor) {
    const required = policy.verificationChecks;
    let passed = 0;
    let lastFailure: string | null = null;
    for (let i = 1; i <= required; i++) {
      const t0 = performance.now();
      const result = await this.check(monitor, policy);
      const execId = `verify-${exec.id}-${exec.attempt}-${i}`;
      await insertCheckIfAbsent(this.prisma, toCheckRow(monitor, result, execId, this.workerId, 'VERIFICATION'));
      if (isFailure(result.outcome)) {
        lastFailure = `${result.outcome.failureType} ${nz(result.outcome.message)}`;
        await this.step(exec, exec.attempt, 'VERIFY', 'FAILED', `Verification check ${i}/${required} failed: ${lastFailure}`, t0);
        break;
      }
      passed++;
      await this.step(exec, exec.attempt, 'VERIFY', 'SUCCEEDED', `Verification check ${i}/${required} passed in ${result.outcome.responseTimeMs} ms`, t0);
      if (i < required) await this.sleep(this.options.verificationSpacingMs);
    }
    if (passed === required) {
      const resolved = await this.detection.markRecoveredByVerification(monitor.id, passed);
      await this.finish(
        exec,
        'SUCCEEDED',
        `Service recovered; verified by ${passed} healthy checks${resolved ? '' : ' (incident was already resolved)'}`,
        'RECOVERED',
      );
      return;
    }
    if (exec.attempt < exec.maxAttempts) {
      const backoff = backoffSecondsForAttempt(policy, exec.attempt);
      const jittered = Math.max(1, Math.trunc(backoff * (0.8 + Math.random() * 0.4)));
      await this.prisma.recoveryExecution.update({
        where: { id: exec.id },
        data: { phase: 'ACTION', status: 'SCHEDULED', nextRunAt: new Date(Date.now() + jittered * 1000), leaseUntil: null, updatedAt: new Date() },
      });
      await this.incidents.addSystemEvent(
        exec.incidentId,
        'RECOVERY',
        `Recovery attempt ${exec.attempt} did not restore the service (${lastFailure}). Next attempt in ${jittered}s`,
      );
      this.events.publish('RECOVERY_UPDATED', exec.organizationId, {
        executionId: exec.id,
        incidentId: exec.incidentId,
        status: 'SCHEDULED',
        phase: 'ACTION',
        attempt: exec.attempt,
      });
      return;
    }
    await this.giveUp(exec, policy, `Recovery failed after ${exec.attempt} attempts: ${lastFailure}`);
  }

  private async giveUp(exec: RecoveryExecution, policy: RecoveryPolicy, msg: string) {
    if (policy.escalateOnFailure) {
      await this.finish(exec, 'ESCALATED', `${msg}. Escalated to administrators.`, 'ESCALATED');
      await this.incidents.escalate(exec.incidentId, msg);
    } else {
      await this.finish(exec, 'FAILED', msg, 'FAILED');
    }
  }

  private async callWebhook(exec: RecoveryExecution, policy: RecoveryPolicy, monitor: Monitor, attempt: number) {
    const t0 = performance.now();
    const breaker = this.breakers.get(`recovery-webhook:${policy.id}`);
    if (!breaker.tryAcquire()) {
      await this.step(exec, attempt, 'WEBHOOK', 'FAILED', 'Circuit breaker open for this webhook; call skipped', t0);
      return;
    }
    try {
      const body = JSON.stringify({
        event: 'sentinelops.recovery',
        executionId: exec.id,
        incidentId: exec.incidentId,
        monitorId: monitor.id,
        monitorName: monitor.name,
        attempt,
        timestamp: new Date().toISOString(),
      });
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-SentinelOps-Event': 'recovery',
        'Idempotency-Key': `${exec.id}-${attempt}`,
      };
      if (policy.webhookSecretEnc !== null) headers['X-SentinelOps-Signature'] = `sha256=${hmac(this.crypto.decrypt(policy.webhookSecretEnc), body)}`;
      const resp = await this.http.execute({
        url: policy.webhookUrl!,
        method: 'POST',
        headers,
        body,
        timeoutMs: policy.actionTimeoutSeconds * 1000,
        followRedirects: false,
      });
      if (resp.status >= 200 && resp.status < 300) {
        breaker.onSuccess();
        await this.step(exec, attempt, 'WEBHOOK', 'SUCCEEDED', `Webhook accepted (HTTP ${resp.status})`, t0);
      } else {
        breaker.onFailure(`HTTP ${resp.status}`);
        await this.step(exec, attempt, 'WEBHOOK', 'FAILED', `Webhook responded HTTP ${resp.status}`, t0);
      }
    } catch (e) {
      const reason = classify(e).message;
      breaker.onFailure(reason);
      await this.step(exec, attempt, 'WEBHOOK', 'FAILED', `Webhook call failed: ${reason}`, t0);
    }
  }

  private async finish(exec: RecoveryExecution, status: RecoveryExecutionStatus, message: string, outcome: string | null) {
    await this.prisma.recoveryExecution.update({
      where: { id: exec.id },
      data: { status, finishedAt: new Date(), nextRunAt: null, leaseUntil: null, outcomeMessage: cut(message, 1000), updatedAt: new Date() },
    });
    if (outcome !== null) await this.incidents.recordRecovery(exec.incidentId, null, outcome, message);
    this.events.publish('RECOVERY_COMPLETED', exec.organizationId, { executionId: exec.id, incidentId: exec.incidentId, status });
    log.info({ executionId: exec.id, incidentId: exec.incidentId, status }, 'Recovery finished');
  }

  private async step(exec: RecoveryExecution, attempt: number, action: string, status: string, detail: string, t0: number) {
    await this.prisma.recoveryStep.create({
      data: {
        id: randomUUID(),
        executionId: exec.id,
        attempt,
        action,
        status,
        detail: cut(detail, 1000),
        durationMs: Math.trunc(performance.now() - t0),
        createdAt: new Date(),
      },
    });
  }

  /** Health check bounded by the policy's action timeout, without monitoring retries. */
  private check(m: Monitor, p: RecoveryPolicy): Promise<ExecutedCheck> {
    return this.checkRunner.run({ ...m, timeoutMs: Math.min(m.timeoutMs, p.actionTimeoutSeconds * 1000), retryCount: 0 }, this.abort.signal);
  }

  /** Pollable sleep for the claim loop: ends early on stop(). */
  private idle(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.stopped) return resolve();
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      this.wakers.add(done);
    });
  }

  /** Pause inside an attempt (between verification checks): ends early only on a forced shutdown. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.abort.signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.abort.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  }
}
