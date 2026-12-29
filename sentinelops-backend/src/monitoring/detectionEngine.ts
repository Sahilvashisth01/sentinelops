import type { AppConfig } from '../config/env.js';
import { getLogger } from '../config/logger.js';
import type { Db, Tx } from '../config/prisma.js';
import type { Monitor } from '../generated/prisma/client.js';
import { insertCheckIfAbsent, lockMonitor, type CheckRow } from '../db/primitives.js';
import type { CheckKind, FailureType as DbFailureType } from '../db/enums.js';
import { isInMaintenance } from '../maintenance/maintenance.js';
import type { EventPublisher, EventType } from '../realtime/eventPublisher.js';
import { isFailure, type CheckOutcome } from './checkEvaluator.js';
import type { ExecutedCheck } from './checkRunner.js';
import { sanitize, type FailureType } from './failure.js';

const log = getLogger('detection');

export type MonitorStatus = 'UP' | 'DEGRADED' | 'DOWN' | 'PAUSED' | 'PENDING';
export type IncidentKind = 'DOWN' | 'DEGRADED';
export type PendingEvent = [EventType, string, Record<string, unknown>];

/**
 * What the detection state machine asks of incident management. Every call runs inside the detection transaction,
 * with the monitor row locked. Implemented by the incident module ({@link ../incident/incidentLifecycle.ts IncidentEngine}).
 */
export interface IncidentLifecycle {
  openOrUpdate(tx: Tx, m: Monitor, kind: IncidentKind, failureType: FailureType | null, message: string | null, firstFailureAt: Date | null, pending: PendingEvent[]): Promise<void>;
  recordOngoingFailure(tx: Tx, m: Monitor, failureType: FailureType | null, message: string | null, pending: PendingEvent[]): Promise<void>;
  autoResolve(tx: Tx, m: Monitor, note: string, byRecovery: boolean, pending: PendingEvent[]): Promise<boolean>;
}

/** Builds the monitor_checks row for an executed check (port of Java MonitorService.toCheck). */
export function toCheckRow(m: Pick<Monitor, 'id' | 'organizationId' | 'region'>, e: ExecutedCheck, executionId: string, workerId: string, kind: CheckKind): CheckRow {
  const o = e.outcome;
  return {
    executionId,
    monitorId: m.id,
    organizationId: m.organizationId,
    startedAt: e.startedAt,
    completedAt: e.completedAt,
    durationMs: e.durationMs,
    responseTimeMs: o.responseTimeMs,
    httpStatus: o.httpStatus,
    responseSize: o.responseSize,
    result: o.result,
    failureType: o.failureType as DbFailureType | null,
    errorMessage: sanitize(o.message),
    workerId,
    region: m.region,
    retryCount: e.retries,
    checkKind: kind,
  };
}

/**
 * Failure-detection state machine (port of the Java DetectionEngine). Each scheduled result is applied with the
 * monitor row locked (SELECT … FOR UPDATE), so results for one monitor are evaluated strictly one at a time no matter
 * how many workers produced them.
 *
 *   PENDING --success--> UP
 *   UP/PENDING/DEGRADED --failure × failureThreshold--> DOWN      (opens/upgrades incident)
 *   UP/PENDING --slow × degradedThreshold--> DEGRADED             (opens WARNING incident)
 *   DOWN --healthy × recoveryThreshold--> UP|DEGRADED             (resolves incident)
 *   DEGRADED --fast success × recoveryThreshold--> UP             (resolves incident)
 *
 * Single failures below the threshold never create incidents. Flapping (too many result transitions in the recent
 * window) is flagged. Maintenance windows suppress incident creation.
 */
export class DetectionEngine {
  constructor(
    private readonly prisma: Db,
    private readonly events: EventPublisher,
    private readonly incidents: IncidentLifecycle,
    private readonly config: AppConfig['monitoring'],
  ) {}

  /**
   * Persists a scheduled check idempotently and applies it to the monitor's health state.
   * @returns false if this execution id was already recorded (duplicate delivery) and nothing was applied.
   */
  async recordScheduledCheck(monitorId: string, executionId: string, workerId: string, executed: ExecutedCheck): Promise<boolean> {
    const pending: PendingEvent[] = [];
    const applied = await this.prisma.$transaction(async (tx) => {
      if (!(await lockMonitor(tx, monitorId))) return false;
      const m = (await tx.monitor.findUnique({ where: { id: monitorId } }))!;
      if (!(await insertCheckIfAbsent(tx, toCheckRow(m, executed, executionId, workerId, 'SCHEDULED')))) {
        log.debug({ executionId }, 'Duplicate execution ignored');
        return false;
      }
      if (!m.active) return true; // paused while the check was in flight: keep the data, skip state changes
      await this.apply(tx, m, executed.outcome, executed.startedAt, pending);
      return true;
    });
    for (const [type, org, payload] of pending) this.events.publish(type, org, payload);
    return applied;
  }

  private async apply(tx: Tx, m: Monitor, o: CheckOutcome, checkStartedAt: Date, pending: PendingEvent[]) {
    const now = new Date();
    const before = m.status as MonitorStatus;
    m.lastCheckedAt = now;
    m.lastResponseTimeMs = o.responseTimeMs;
    m.lastStatusCode = o.httpStatus;
    switch (o.result) {
      case 'FAILURE':
        m.consecutiveFailures += 1;
        m.consecutiveSuccesses = 0;
        m.consecutiveSlow = 0;
        if (m.firstFailureAt === null) m.firstFailureAt = checkStartedAt;
        m.lastFailureType = o.failureType;
        break;
      case 'DEGRADED':
        m.consecutiveSlow += 1;
        m.consecutiveSuccesses += 1;
        m.consecutiveFailures = 0;
        m.lastFailureType = 'HIGH_LATENCY';
        break;
      case 'SUCCESS':
        m.consecutiveSuccesses += 1;
        m.consecutiveFailures = 0;
        m.consecutiveSlow = 0;
        break;
    }
    await this.updateFlapping(tx, m);
    const inMaintenance = await isInMaintenance(tx, m.organizationId, m.id, now);
    let after: MonitorStatus = before;
    switch (before) {
      case 'PENDING':
      case 'UP':
        if (isFailure(o) && m.consecutiveFailures >= m.failureThreshold) after = 'DOWN';
        else if (m.consecutiveSlow >= m.degradedThreshold) after = 'DEGRADED';
        else if (before === 'PENDING' && !isFailure(o)) after = 'UP';
        break;
      case 'DEGRADED':
        if (isFailure(o) && m.consecutiveFailures >= m.failureThreshold) after = 'DOWN';
        else if (o.result === 'SUCCESS' && m.consecutiveSuccesses >= m.recoveryThreshold) after = 'UP';
        break;
      case 'DOWN':
        if (!isFailure(o) && m.consecutiveSuccesses >= m.recoveryThreshold) {
          after = m.consecutiveSlow >= m.degradedThreshold ? 'DEGRADED' : 'UP';
        } else if (isFailure(o)) {
          await this.incidents.recordOngoingFailure(tx, m, o.failureType, o.message, pending);
        }
        break;
      case 'PAUSED':
        break;
    }
    if (after !== before) {
      m.status = after;
      m.lastStatusChangeAt = now;
      await this.onTransition(tx, m, before, after, o, inMaintenance, pending);
    } else if (after === 'DEGRADED' && o.result === 'DEGRADED') {
      await this.incidents.recordOngoingFailure(tx, m, 'HIGH_LATENCY', o.message, pending);
    }
    if (!isFailure(o) && m.status !== 'DOWN') m.firstFailureAt = null;

    // Like the JPA entity save in Java: a detection write bumps the optimistic-lock version.
    await tx.monitor.update({
      where: { id: m.id },
      data: {
        status: m.status,
        flapping: m.flapping,
        consecutiveFailures: m.consecutiveFailures,
        consecutiveSuccesses: m.consecutiveSuccesses,
        consecutiveSlow: m.consecutiveSlow,
        firstFailureAt: m.firstFailureAt,
        lastFailureType: m.lastFailureType,
        lastCheckedAt: m.lastCheckedAt,
        lastResponseTimeMs: m.lastResponseTimeMs,
        lastStatusCode: m.lastStatusCode,
        lastStatusChangeAt: m.lastStatusChangeAt,
        version: { increment: 1 },
        updatedAt: now,
      },
    });
    pending.push([
      after !== before ? 'MONITOR_STATUS_CHANGED' : 'METRICS_UPDATED',
      m.organizationId,
      { monitorId: m.id, status: m.status, result: o.result, responseTimeMs: o.responseTimeMs, httpStatus: o.httpStatus },
    ]);
  }

  private async onTransition(tx: Tx, m: Monitor, before: MonitorStatus, after: MonitorStatus, o: CheckOutcome, inMaintenance: boolean, pending: PendingEvent[]) {
    log.info({ monitorId: m.id, name: m.name, from: before, to: after }, 'Monitor status changed');
    switch (after) {
      case 'DOWN':
        if (inMaintenance) log.info({ monitorId: m.id }, 'Monitor is DOWN during a maintenance window; incident suppressed');
        else await this.incidents.openOrUpdate(tx, m, 'DOWN', o.failureType, o.message, m.firstFailureAt, pending);
        break;
      case 'DEGRADED':
        if (before === 'DOWN') {
          await this.incidents.autoResolve(tx, m, `Service is responding again (still degraded) after ${m.consecutiveSuccesses} consecutive successful checks`, false, pending);
        } else if (!inMaintenance) {
          await this.incidents.openOrUpdate(tx, m, 'DEGRADED', 'HIGH_LATENCY', o.message, null, pending);
        }
        break;
      case 'UP':
        await this.incidents.autoResolve(tx, m, `Recovered: ${m.consecutiveSuccesses} consecutive successful checks`, false, pending);
        break;
      default:
        break;
    }
  }

  /** Recovery verification confirmed health: move the monitor to UP and resolve its incident. */
  async markRecoveredByVerification(monitorId: string, verifiedChecks: number): Promise<boolean> {
    const pending: PendingEvent[] = [];
    const resolved = await this.prisma.$transaction(async (tx) => {
      if (!(await lockMonitor(tx, monitorId))) return false;
      const m = (await tx.monitor.findUnique({ where: { id: monitorId } }))!;
      if (m.active) {
        const now = new Date();
        Object.assign(m, { status: 'UP', lastStatusChangeAt: now, consecutiveFailures: 0, consecutiveSlow: 0, consecutiveSuccesses: verifiedChecks, firstFailureAt: null });
        await tx.monitor.update({
          where: { id: m.id },
          data: { status: 'UP', lastStatusChangeAt: now, consecutiveFailures: 0, consecutiveSlow: 0, consecutiveSuccesses: verifiedChecks, firstFailureAt: null, version: { increment: 1 }, updatedAt: now },
        });
        pending.push(['MONITOR_STATUS_CHANGED', m.organizationId, { monitorId: m.id, status: 'UP' }]);
      }
      return this.incidents.autoResolve(tx, m, `Recovered after automated recovery, verified by ${verifiedChecks} consecutive healthy checks`, true, pending);
    });
    for (const [type, org, payload] of pending) this.events.publish(type, org, payload);
    return resolved;
  }

  private async updateFlapping(tx: Tx, m: Monitor) {
    const window = this.config.flappingWindow;
    const rows = await tx.$queryRaw<{ result: string }[]>`
      SELECT result FROM monitor_checks WHERE monitor_id = CAST(${m.id} AS uuid) AND check_kind = 'SCHEDULED'
      ORDER BY started_at DESC LIMIT ${window}`;
    let transitions = 0;
    for (let i = 1; i < rows.length; i++) {
      if ((rows[i - 1]!.result === 'FAILURE') !== (rows[i]!.result === 'FAILURE')) transitions++;
    }
    const flapping = rows.length >= Math.min(window, 6) && transitions >= this.config.flappingTransitions;
    if (flapping !== m.flapping) {
      m.flapping = flapping;
      log.info({ monitorId: m.id, flapping, transitions, window: rows.length }, 'Flapping state changed');
    }
  }
}
