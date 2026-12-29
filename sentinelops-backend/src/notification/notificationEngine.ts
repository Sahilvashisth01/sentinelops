import { randomUUID } from 'node:crypto';
import cron, { type ScheduledTask } from 'node-cron';
import type { Lifecycle } from '../common/lifecycle.js';
import { ApiException } from '../common/errors.js';
import { getLogger } from '../config/logger.js';
import type { Db, Tx } from '../config/prisma.js';
import type { Incident, Monitor, NotificationChannel, NotificationEvent } from '../generated/prisma/client.js';
import { severityAtLeast, type ChannelType, type NotificationEventType } from '../db/enums.js';
import type { AuditService } from '../audit/auditService.js';
import { sanitize } from '../monitoring/failure.js';
import type { Metrics } from '../ops/metrics.js';
import type { EventPublisher, EventType } from '../realtime/eventPublisher.js';
import type { CircuitBreakerRegistry } from '../resilience/circuitBreaker.js';
import type { Tenant } from '../security/principal.js';
import { DeliveryError, type ChannelSenders } from './channelSenders.js';
import { routes, type NotificationService } from './notificationService.js';

const log = getLogger('notifications');

type Pending = Array<[EventType, string, Record<string, unknown>]>;
type IncidentRef = Pick<Incident, 'id' | 'organizationId' | 'number' | 'title' | 'status' | 'severity' | 'failureType' | 'description'>;
type MonitorRef = Pick<Monitor, 'id' | 'name' | 'flapping'>;

export interface TestResult {
  delivered: boolean;
  status: string;
  error: string | null;
}

/** How long a claimed delivery stays reserved for the claiming node (crash => re-claimed afterwards). */
const CLAIM_LEASE_SECONDS = 60;
const CLAIM_BATCH = 25;

/**
 * Exponential backoff with full jitter for failed deliveries: random(0, min(10 min, 5 s * 2^attempt)), floor 2 s
 * (identical to the Java NotificationService.backoff).
 */
export function deliveryBackoffMs(attempt: number, random: () => number = Math.random): number {
  const cap = 600_000;
  const exp = Math.min(cap, 5_000 * 2 ** Math.min(attempt, 16));
  return Math.max(2_000, Math.floor(random() * (exp + 1)));
}

export function alertSubject(type: NotificationEventType, incident: Pick<Incident, 'severity' | 'title'>, monitor: Pick<Monitor, 'name'>): string {
  switch (type) {
    case 'INCIDENT_OPENED':
      return `[${incident.severity}] ${incident.title}`;
    case 'INCIDENT_RESOLVED':
      return `[RESOLVED] ${incident.title.replace(' is down', ' recovered').replace(' is degraded', ' recovered')}`;
    case 'INCIDENT_ESCALATED':
      return `[ESCALATED] ${incident.title}`;
    case 'RECOVERY_STARTED':
      return `[RECOVERY] Automated recovery started for ${monitor.name}`;
    case 'RECOVERY_SUCCEEDED':
      return `[RECOVERY] ${monitor.name} recovered after automated recovery`;
    case 'TEST':
      return 'Test';
  }
}

export function alertBody(incident: IncidentRef, monitor: Pick<Monitor, 'name'>, extra: string | null): string {
  return (
    `Monitor: ${monitor.name}\nIncident #${incident.number} - ${incident.status}\nSeverity: ${incident.severity}` +
    (incident.failureType !== null ? `\nFailure: ${incident.failureType}` : '') +
    (incident.description !== null ? `\n${incident.description}` : '') +
    (extra !== null ? `\n${extra}` : '')
  );
}

function wanted(c: NotificationChannel, type: NotificationEventType): boolean {
  switch (type) {
    case 'INCIDENT_OPENED':
    case 'RECOVERY_STARTED':
      return c.notifyOnOpen;
    case 'INCIDENT_RESOLVED':
    case 'RECOVERY_SUCCEEDED':
      return c.notifyOnResolve;
    case 'INCIDENT_ESCALATED':
      return c.notifyOnEscalation;
    case 'TEST':
      return true;
  }
}

const cut = (s: string, n: number) => (s.length > n ? s.substring(0, n) : s);

/**
 * Alert generation and delivery (port of the Java NotificationService delivery half + NotificationDispatcher).
 *
 * Generation ({@link notifyIncident}) runs inside the incident transaction and only writes an outbox row per matching
 * channel (PENDING), so alerts are created atomically with the incident they describe. It runs under a SAVEPOINT:
 * if alert generation fails, the incident change still commits.
 *
 * Delivery happens later in the dispatcher (API role), outside any database transaction: due rows are claimed with
 * FOR UPDATE SKIP LOCKED and a 60 s lease (safe with several API nodes), sent through the channel's circuit breaker,
 * and retried with exponential backoff + full jitter up to maxAttempts. Alert storms are prevented by a dedup key per
 * (channel, incident, event type), flapping suppression and per-channel cooldown windows.
 */
export class NotificationEngine {
  private task: ScheduledTask | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;

  constructor(
    private readonly prisma: Db,
    private readonly channels: NotificationService,
    private readonly senders: ChannelSenders,
    private readonly breakers: CircuitBreakerRegistry,
    private readonly audit: AuditService,
    private readonly events: EventPublisher,
    private readonly metrics?: Metrics,
  ) {}

  // ================================================================== generation (inside the caller's transaction)

  /**
   * Fans an incident lifecycle event out to every matching channel (severity filter, monitor routing, event
   * toggles) and creates in-app notifications. Deduplicated per (channel, incident, event type) and rate limited per
   * (channel, monitor, event type) cooldown window; suppressed alerts are still recorded.
   */
  async notifyIncident(tx: Tx, incident: IncidentRef, monitor: MonitorRef, type: NotificationEventType, extra: string | null, pending: Pending): Promise<void> {
    const local: Pending = [];
    await tx.$executeRawUnsafe('SAVEPOINT sentinel_notify');
    try {
      await this.fanOut(tx, incident, monitor, type, extra, local);
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT sentinel_notify');
      pending.push(...local);
    } catch (e) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT sentinel_notify');
      this.metrics?.errors.inc({ component: 'notification-fanout' });
      log.error({ err: e, incidentId: incident.id, type }, 'Alert generation failed; the incident change is kept');
    }
  }

  private async fanOut(tx: Tx, incident: IncidentRef, monitor: MonitorRef, type: NotificationEventType, extra: string | null, pending: Pending) {
    const subject = alertSubject(type, incident, monitor);
    const body = alertBody(incident, monitor, extra);
    const now = new Date();
    const channels = await tx.notificationChannel.findMany({ where: { organizationId: incident.organizationId, enabled: true }, orderBy: { name: 'asc' } });
    for (const c of channels) {
      if (!routes(c, monitor.id)) continue;
      if (!severityAtLeast(incident.severity, c.minSeverity)) continue;
      if (!wanted(c, type)) continue;
      const dedupKey = `${c.id}:${incident.id}:${type}`;
      if ((await tx.notificationEvent.count({ where: { dedupKey } })) > 0) continue;
      let status = 'PENDING';
      let lastError: string | null = null;
      if (type === 'INCIDENT_OPENED' && monitor.flapping) {
        status = 'SUPPRESSED';
        lastError = 'Suppressed: monitor is flapping';
      } else if (c.cooldownSeconds > 0 && type === 'INCIDENT_OPENED' && (await this.sentRecently(tx, c.id, monitor.id, type, new Date(now.getTime() - c.cooldownSeconds * 1000)))) {
        status = 'SUPPRESSED';
        lastError = `Suppressed: cooldown window of ${c.cooldownSeconds}s`;
      }
      // ON CONFLICT (dedup_key) DO NOTHING: a concurrent writer of the same alert can never fail this transaction.
      await tx.notificationEvent.createMany({
        data: [
          {
            id: randomUUID(),
            organizationId: c.organizationId,
            channelId: c.id,
            incidentId: incident.id,
            monitorId: monitor.id,
            eventType: type,
            dedupKey,
            subject: cut(subject, 255),
            body: cut(body, 4000),
            severity: incident.severity,
            status,
            lastError,
            nextAttemptAt: status === 'PENDING' ? now : null,
            createdAt: now,
          },
        ],
        skipDuplicates: true,
      });
    }
    await this.createInApp(tx, incident, subject, body, pending);
  }

  private async sentRecently(tx: Tx, channelId: string, monitorId: string, eventType: string, since: Date) {
    const n = await tx.notificationEvent.count({
      where: { channelId, monitorId, eventType, status: { in: ['PENDING', 'SENDING', 'SENT'] }, createdAt: { gt: since } },
    });
    return n > 0;
  }

  private async createInApp(tx: Tx, incident: IncidentRef, title: string, body: string, pending: Pending) {
    const members = await tx.organizationMember.findMany({
      where: { organizationId: incident.organizationId, user: { notifyInApp: true } },
      select: { userId: true },
    });
    if (members.length === 0) return;
    const now = new Date();
    await tx.inAppNotification.createMany({
      data: members.map((m) => ({
        id: randomUUID(),
        organizationId: incident.organizationId,
        userId: m.userId,
        title: cut(title, 255),
        body: cut(body, 1000),
        severity: incident.severity,
        link: `/incidents/${incident.id}`,
        createdAt: now,
      })),
    });
    pending.push(['NOTIFICATION_CREATED', incident.organizationId, { incidentId: incident.id, title }]);
  }

  // ================================================================== delivery (no transaction held across I/O)

  /** Claims due deliveries (PENDING/FAILED due, or SENDING whose lease expired after a crash). */
  async claimDue(limit = CLAIM_BATCH): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE notification_events SET status = 'SENDING', next_attempt_at = now() + make_interval(secs => ${CLAIM_LEASE_SECONDS})
       WHERE id IN (SELECT id FROM notification_events
                     WHERE status IN ('PENDING','FAILED','SENDING') AND next_attempt_at IS NOT NULL
                       AND next_attempt_at <= now() AND attempts < max_attempts
                     ORDER BY next_attempt_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id`;
    return rows.map((r) => r.id);
  }

  /** Delivers one claimed event. Never throws for delivery failures (they are recorded on the row). */
  async deliver(eventId: string): Promise<void> {
    const e = await this.prisma.notificationEvent.findUnique({ where: { id: eventId } });
    if (!e || e.status === 'SENT') return;
    const c = e.channelId === null ? null : await this.prisma.notificationChannel.findUnique({ where: { id: e.channelId } });
    if (!c || !c.enabled) {
      await this.prisma.notificationEvent.update({
        where: { id: e.id },
        data: { status: 'SUPPRESSED', lastError: 'Channel removed or disabled', nextAttemptAt: null },
      });
      return;
    }
    await this.attempt(e, c);
  }

  /** One dispatcher pass: claim and deliver due alerts. Returns the number of claimed deliveries. */
  async dispatchOnce(): Promise<number> {
    let claimed: string[];
    try {
      claimed = await this.claimDue();
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'Notification claim failed');
      return 0;
    }
    for (const id of claimed) {
      if (this.stopped) break; // leftovers are re-claimed when their lease expires
      try {
        await this.deliver(id);
      } catch (err) {
        this.metrics?.errors.inc({ component: 'notification-delivery' });
        log.error({ err, deliveryId: id }, 'Notification delivery crashed; it is retried after its lease expires');
      }
    }
    return claimed.length;
  }

  /**
   * Sends the delivery through the channel's circuit breaker and records the outcome.
   * @returns true if delivered.
   */
  private async attempt(e: NotificationEvent, c: NotificationChannel): Promise<boolean> {
    const breaker = this.breakers.get(`notify:${c.type}:${c.id}`);
    if (!breaker.tryAcquire()) {
      await this.prisma.notificationEvent.update({
        where: { id: e.id },
        data: {
          status: 'FAILED',
          lastError: 'Circuit open for this channel; delivery deferred',
          nextAttemptAt: breaker.retryAt() ?? new Date(Date.now() + 30_000),
        },
      });
      e.status = 'FAILED';
      e.lastError = 'Circuit open for this channel; delivery deferred';
      return false;
    }
    // Count the attempt before sending, so a process that crashes mid-send still consumes an attempt (no endless
    // crash/redeliver loop); the claim lease keeps other nodes away meanwhile.
    const attempts = e.attempts + 1;
    await this.prisma.notificationEvent.update({ where: { id: e.id }, data: { attempts } });
    try {
      await this.senders.send(c.type as ChannelType, this.channels.config(c), {
        eventType: e.eventType,
        subject: e.subject,
        body: e.body,
        severity: e.severity,
        data: e.incidentId === null ? {} : { incidentId: e.incidentId, monitorId: String(e.monitorId) },
      });
    } catch (err) {
      const reason = sanitize(err instanceof DeliveryError ? err.message : `Delivery failed: ${(err as Error)?.name ?? 'Error'}`) ?? 'Delivery failed';
      breaker.onFailure(reason);
      const exhausted = attempts >= e.maxAttempts;
      await this.prisma.notificationEvent.update({
        where: { id: e.id },
        data: { status: 'FAILED', lastError: reason, nextAttemptAt: exhausted ? null : new Date(Date.now() + deliveryBackoffMs(attempts)) },
      });
      if (exhausted) await this.audit.system(e.organizationId, 'ALERT_DELIVERY_FAILED', 'ALERT_DELIVERY', e.id, `${c.name}: ${reason}`);
      Object.assign(e, { status: 'FAILED', lastError: reason, attempts });
      log.info({ deliveryId: e.id, channel: c.name, attempts, exhausted, reason }, 'Alert delivery failed');
      this.events.publish('ALERT_FAILED', e.organizationId, { deliveryId: e.id, channel: c.name, eventType: e.eventType, attempts, exhausted });
      return false;
    }
    breaker.onSuccess();
    await this.prisma.notificationEvent.update({
      where: { id: e.id },
      data: { status: 'SENT', sentAt: new Date(), nextAttemptAt: null, lastError: null },
    });
    Object.assign(e, { status: 'SENT', lastError: null, attempts });
    this.events.publish('ALERT_DELIVERED', e.organizationId, { deliveryId: e.id, channel: c.name, eventType: e.eventType });
    if (e.incidentId !== null) {
      await this.audit.system(e.organizationId, 'ALERT_DELIVERED', 'ALERT_DELIVERY', e.id, `${c.name}: ${e.subject}`);
    }
    return true;
  }

  // ================================================================== channel test (POST /channels/{id}/test)

  async test(t: Tenant, id: string): Promise<TestResult> {
    const c = await this.prisma.notificationChannel.findFirst({ where: { id, organizationId: t.orgId } });
    if (!c) throw ApiException.notFound('Alert channel');
    // Inserted as SENDING with a lease so the dispatcher cannot pick it up while this request delivers it.
    const e = await this.prisma.notificationEvent.create({
      data: {
        id: randomUUID(),
        organizationId: c.organizationId,
        channelId: c.id,
        eventType: 'TEST',
        dedupKey: `test:${randomUUID()}`,
        subject: 'Test notification from SentinelOps',
        body: cut(`This is a test alert for channel '${c.name}'. Delivery works!`, 4000),
        severity: 'INFO',
        status: 'SENDING',
        nextAttemptAt: new Date(Date.now() + CLAIM_LEASE_SECONDS * 1000),
        createdAt: new Date(),
      },
    });
    const ok = await this.attempt(e, c);
    await this.audit.record(t, 'ALERT_CHANNEL_TESTED', 'ALERT_CHANNEL', id, ok ? 'delivered' : `failed: ${e.lastError}`);
    return { delivered: ok, status: e.status, error: e.lastError };
  }

  // ================================================================== dispatcher lifecycle (API role)

  start(lifecycle: Lifecycle, pollIntervalMs: number): void {
    const loop = async () => {
      while (!this.stopped) {
        const claimed = await this.dispatchOnce();
        if (this.stopped) break;
        // A full batch means more is due: keep draining instead of sleeping (Phase 9: an outage of 200 monitors
        // took 16 s to alert because every batch of 25 waited a full poll interval).
        if (claimed >= CLAIM_BATCH) continue;
        await new Promise<void>((r) => {
          const timer = setTimeout(r, pollIntervalMs);
          timer.unref();
          // stop() wakes the loop instead of waiting out the poll interval.
          this.wake = () => {
            clearTimeout(timer);
            r();
          };
        });
        this.wake = null;
      }
    };
    // Java ran the dispatcher with fixedDelay; an async loop is the Node equivalent (no overlapping passes).
    const startTimer = setTimeout(() => {
      this.running = loop();
    }, 3000);
    startTimer.unref();
    // node-cron reports the outbox backlog once a minute (operational visibility of stuck alerts).
    this.task = cron.schedule('0 * * * * *', () => void this.reportBacklog(), { noOverlap: true });
    lifecycle.onStop('notification-dispatcher', async () => {
      clearTimeout(startTimer);
      await this.stop();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.task?.stop();
    await this.running;
  }

  private async reportBacklog() {
    try {
      const due = await this.prisma.notificationEvent.count({
        where: { status: { in: ['PENDING', 'FAILED'] }, nextAttemptAt: { not: null, lte: new Date(Date.now() - 300_000) } },
      });
      if (due > 0) log.warn({ overdue: due }, 'Alert deliveries overdue by more than 5 minutes');
    } catch {
      /* database unavailable: the dispatcher logs it already */
    }
  }
}
