import { randomUUID } from 'node:crypto';
import { getLogger } from '../config/logger.js';
import type { Db, Tx } from '../config/prisma.js';
import type { Incident, Monitor } from '../generated/prisma/client.js';
import { nextIncidentNumber } from '../db/primitives.js';
import { severityAtLeast, type NotificationEventType, type Severity } from '../db/enums.js';
import type { AuditService } from '../audit/auditService.js';
import { failureLabel, rootCauseCategory, type FailureType } from '../monitoring/failure.js';
import type { IncidentKind, IncidentLifecycle, PendingEvent } from '../monitoring/detectionEngine.js';
import type { NotificationEngine } from '../notification/notificationEngine.js';
import type { EventPublisher } from '../realtime/eventPublisher.js';
import type { RecoveryService } from '../recovery/recoveryService.js';
import { ACTIVE_STATUSES, addIncidentEvent, durationMs, humanDuration, incidentPayload, isActive, lockIncident, type IncidentService } from './incidentService.js';

const log = getLogger('incidents');

/** Severity of an automatically opened incident (port of the Java SeverityPolicy). */
export function severityOf(kind: IncidentKind, type: FailureType | null): Severity {
  if (kind === 'DEGRADED') return 'WARNING';
  if (type === null) return 'MAJOR';
  switch (type) {
    case 'DNS_FAILURE':
    case 'CONNECTION_REFUSED':
    case 'CONNECTION_TIMEOUT':
    case 'CONNECTION_RESET':
    case 'TIMEOUT':
    case 'TLS_ERROR':
      return 'CRITICAL';
    case 'HTTP_5XX':
    case 'UNEXPECTED_STATUS':
    case 'MALFORMED_RESPONSE':
      return 'MAJOR';
    case 'RESPONSE_VALIDATION':
    case 'UNEXPECTED_BODY':
    case 'RESPONSE_TOO_LARGE':
    case 'HIGH_LATENCY':
    case 'UNKNOWN':
      return 'WARNING';
    case 'BLOCKED_TARGET':
      return 'INFO';
  }
}

/** "<label>: <message>" (or just the message when the failure type is unknown). */
export function describe(type: FailureType | null, message: string | null): string {
  if (type === null) return message ?? '';
  return failureLabel(type) + (message != null && message.trim() !== '' ? `: ${message}` : '');
}

/**
 * Automatic incident lifecycle (the "system lifecycle" half of the Java IncidentService).
 *
 * The {@link IncidentLifecycle} methods are called by the detection engine inside its transaction with the monitor
 * row locked, so for one monitor they run strictly one at a time across every worker. The partial unique index
 * ux_incidents_active_monitor additionally guarantees at most one active incident per monitor at the database level.
 * Alerts are written to the outbox in the same transaction (under a savepoint) and recovery executions are scheduled
 * in it too, so an incident, its alerts and its recovery either all exist or none do - and a failure while generating
 * alerts never rolls back the incident.
 */
export class IncidentEngine implements IncidentLifecycle {
  constructor(
    private readonly prisma: Db,
    private readonly incidents: IncidentService,
    private readonly notifications: NotificationEngine,
    private readonly recovery: RecoveryService,
    private readonly audit: AuditService,
    private readonly events: EventPublisher,
  ) {}

  private findActive(tx: Tx, monitorId: string) {
    return tx.incident.findFirst({ where: { monitorId, status: { in: ACTIVE_STATUSES } } });
  }

  /**
   * Opens an incident for the monitor or, if one is already active, updates it (deduplication). A DEGRADED incident
   * is upgraded in place when the monitor goes DOWN.
   */
  async openOrUpdate(
    tx: Tx,
    m: Monitor,
    kind: IncidentKind,
    type: FailureType | null,
    message: string | null,
    firstFailureAt: Date | null,
    pending: PendingEvent[],
  ): Promise<void> {
    const now = new Date();
    const existing = await this.findActive(tx, m.id);
    if (existing) {
      const data: Partial<Incident> = { lastDetectedAt: now, failedChecks: existing.failedChecks + 1, updatedAt: now };
      const upgrade = kind === 'DOWN' && existing.kind === 'DEGRADED';
      if (upgrade) {
        const sev = severityOf(kind, type);
        Object.assign(data, {
          kind: 'DOWN',
          title: `${m.name} is down`,
          failureType: type,
          rootCauseCategory: type === null ? null : rootCauseCategory(type),
          description: cut(describe(type, message), 2000),
          ...(severityAtLeast(sev, existing.severity) ? { severity: sev } : {}),
        });
      }
      const inc = await tx.incident.update({ where: { id: existing.id }, data });
      if (upgrade) {
        await addIncidentEvent(tx, inc, 'ESCALATED', `Monitor went from DEGRADED to DOWN: ${describe(type, message)}`, null);
        pending.push(['INCIDENT_UPDATED', inc.organizationId, incidentPayload(inc)]);
        await this.notifications.notifyIncident(tx, inc, m, 'INCIDENT_ESCALATED', 'Monitor is now DOWN', pending);
        await this.recovery.onIncidentOpened(tx, inc, m);
      }
      return;
    }
    const number = await nextIncidentNumber(tx, m.organizationId);
    const failedChecks = kind === 'DOWN' ? m.failureThreshold : m.degradedThreshold;
    const inc = await tx.incident.create({
      data: {
        id: randomUUID(),
        organizationId: m.organizationId,
        monitorId: m.id,
        number,
        kind,
        title: cut(`${m.name}${kind === 'DOWN' ? ' is down' : ' is degraded'}`, 255),
        description: cut(describe(type, message), 2000),
        severity: severityOf(kind, type),
        status: 'OPEN',
        failureType: type,
        rootCauseCategory: type === null ? null : rootCauseCategory(type),
        firstFailureAt: firstFailureAt ?? now,
        firstDetectedAt: now,
        lastDetectedAt: now,
        failedChecks,
        createdAt: now,
        updatedAt: now,
      },
    });
    await addIncidentEvent(
      tx,
      inc,
      'CREATED',
      `Incident opened after ${failedChecks} consecutive ${kind === 'DOWN' ? 'failed' : 'slow'} checks. ${describe(type, message)}` +
        (m.flapping ? ' (monitor is flapping)' : ''),
      null,
    );
    await this.audit.system(m.organizationId, 'INCIDENT_OPENED', 'INCIDENT', inc.id, `#${inc.number} ${inc.title}`, tx);
    pending.push(['INCIDENT_CREATED', inc.organizationId, incidentPayload(inc)]);
    log.info({ incidentId: inc.id, number: Number(inc.number), monitorId: m.id, kind, severity: inc.severity }, 'Incident opened');
    await this.notifications.notifyIncident(tx, inc, m, 'INCIDENT_OPENED', null, pending);
    await this.recovery.onIncidentOpened(tx, inc, m);
  }

  async recordOngoingFailure(tx: Tx, m: Monitor, type: FailureType | null, message: string | null, _pending: PendingEvent[]): Promise<void> {
    const inc = await this.findActive(tx, m.id);
    if (!inc) return;
    const now = new Date();
    const changed = type !== null && type !== inc.failureType;
    const updated = await tx.incident.update({
      where: { id: inc.id },
      data: {
        lastDetectedAt: now,
        failedChecks: inc.failedChecks + 1,
        ...(changed ? { failureType: type, rootCauseCategory: rootCauseCategory(type) } : {}),
        updatedAt: now,
      },
    });
    if (changed) await addIncidentEvent(tx, updated, 'FAILURE_CHANGED', `Failure changed to ${describe(type, message)}`, null);
  }

  /** Resolves the monitor's active incident (automatic recovery confirmation). */
  async autoResolve(tx: Tx, m: Monitor, note: string, viaRecovery: boolean, pending: PendingEvent[]): Promise<boolean> {
    const active = await this.findActive(tx, m.id);
    if (!active) return false;
    const locked = (await lockIncident(tx, active.id))!;
    let inc = await this.incidents.resolveInternal(tx, locked, note, null, pending);
    if (viaRecovery) inc = await tx.incident.update({ where: { id: inc.id }, data: { recoveryOutcome: 'RECOVERED' } });
    const type: NotificationEventType = viaRecovery ? 'RECOVERY_SUCCEEDED' : 'INCIDENT_RESOLVED';
    await this.notifications.notifyIncident(tx, inc, m, type, `Downtime: ${humanDuration(durationMs(inc))}`, pending);
    log.info({ incidentId: inc.id, monitorId: m.id, viaRecovery }, 'Incident resolved automatically');
    return true;
  }

  // ------------------------------------------------------------------ recovery engine callbacks (own transactions)

  /** Recovery failed: raise to CRITICAL and notify the escalation channels. */
  async escalate(incidentId: string, reason: string): Promise<void> {
    await this.inTransaction(async (tx, pending) => {
      const found = await lockIncident(tx, incidentId);
      if (!found || !isActive(found.status)) return;
      const inc = await tx.incident.update({ where: { id: incidentId }, data: { severity: 'CRITICAL', updatedAt: new Date() } });
      await addIncidentEvent(tx, inc, 'ESCALATED', reason, null);
      await this.audit.system(inc.organizationId, 'INCIDENT_ESCALATED', 'INCIDENT', inc.id, reason, tx);
      pending.push(['INCIDENT_UPDATED', inc.organizationId, incidentPayload(inc)]);
      const m = await tx.monitor.findUnique({ where: { id: inc.monitorId } });
      if (m) await this.notifications.notifyIncident(tx, inc, m, 'INCIDENT_ESCALATED', reason, pending);
    });
  }

  async recordRecovery(incidentId: string, action: string | null, outcome: string | null, message: string): Promise<void> {
    await this.inTransaction(async (tx, pending) => {
      const found = await tx.incident.findUnique({ where: { id: incidentId } });
      if (!found) return;
      const inc = await tx.incident.update({
        where: { id: incidentId },
        data: {
          ...(action !== null ? { recoveryAction: cut(action, 255) } : {}),
          ...(outcome !== null ? { recoveryOutcome: outcome } : {}),
          updatedAt: new Date(),
        },
      });
      await addIncidentEvent(tx, inc, 'RECOVERY', message, null);
      pending.push(['INCIDENT_UPDATED', inc.organizationId, incidentPayload(inc)]);
    });
  }

  async addSystemEvent(incidentId: string, type: string, message: string): Promise<void> {
    const inc = await this.prisma.incident.findUnique({ where: { id: incidentId }, select: { id: true, organizationId: true } });
    if (inc) await addIncidentEvent(this.prisma, inc, type, message, null);
  }

  /** Fans an alert out in its own transaction (recovery NOTIFY_TEAM). */
  async notify(incidentId: string, type: NotificationEventType, extra: string | null): Promise<void> {
    await this.inTransaction(async (tx, pending) => {
      const inc = await tx.incident.findUnique({ where: { id: incidentId } });
      if (!inc) return;
      const m = await tx.monitor.findUnique({ where: { id: inc.monitorId } });
      if (m) await this.notifications.notifyIncident(tx, inc, m, type, extra, pending);
    });
  }

  /** Runs `fn` in a transaction and publishes the queued events only after it commits. Public for tests. */
  async inTransaction(fn: (tx: Tx, pending: PendingEvent[]) => Promise<void>) {
    const pending: PendingEvent[] = [];
    await this.prisma.$transaction((tx) => fn(tx, pending));
    for (const [type, org, payload] of pending) this.events.publish(type, org, payload);
  }
}

const cut = (s: string, n: number) => (s.length > n ? s.substring(0, n) : s);
