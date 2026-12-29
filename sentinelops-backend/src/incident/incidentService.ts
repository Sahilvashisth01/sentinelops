import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../config/prisma.js';
import type { Incident } from '../generated/prisma/client.js';
import { ApiException } from '../common/errors.js';
import { MAX_PAGE_SIZE, pageOf, pageRequest, type PageResponse } from '../common/pagination.js';
import { INCIDENT_STATUSES, type IncidentStatus, type Severity } from '../db/enums.js';
import type { AuditService } from '../audit/auditService.js';
import type { EventPublisher, EventType } from '../realtime/eventPublisher.js';
import type { Tenant } from '../security/principal.js';
import type { MembershipLookup } from '../security/tenant.js';
import type { RecoveryService } from '../recovery/recoveryService.js';

const SORTS = new Set(['firstDetectedAt', 'severity', 'status', 'number', 'resolvedAt']);
export const ACTIVE_STATUSES: IncidentStatus[] = ['OPEN', 'ACKNOWLEDGED', 'INVESTIGATING'];
export const isActive = (s: string) => (ACTIVE_STATUSES as string[]).includes(s);

export interface IncidentSearch {
  state?: string;
  severity?: Severity;
  monitorId?: string;
  from?: Date;
  to?: Date;
  q?: string;
}

export interface IncidentSummary {
  id: string;
  number: number;
  monitorId: string;
  monitorName: string | null;
  title: string;
  severity: string;
  status: string;
  kind: string;
  failureType: string | null;
  rootCauseCategory: string | null;
  firstFailureAt: Date;
  firstDetectedAt: Date;
  lastDetectedAt: Date;
  resolvedAt: Date | null;
  durationSeconds: number;
  failedChecks: number;
  assigneeId: string | null;
  assigneeName: string | null;
  recoveryOutcome: string | null;
}

/** Duration of an incident: first failure until resolution (or now while active). */
export function durationMs(i: Pick<Incident, 'firstFailureAt' | 'resolvedAt'>, now = Date.now()): number {
  return (i.resolvedAt ? i.resolvedAt.getTime() : now) - i.firstFailureAt.getTime();
}

export function humanDuration(ms: number): string {
  const s = Math.trunc(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.trunc(s / 60)}m ${s % 60}s`;
  return `${Math.trunc(s / 3600)}h ${Math.trunc((s % 3600) / 60)}m`;
}

/** Realtime payload of incident events. */
export function incidentPayload(i: Pick<Incident, 'id' | 'monitorId' | 'number' | 'title' | 'status' | 'severity'>) {
  return { incidentId: i.id, monitorId: i.monitorId, number: Number(i.number), title: i.title, status: i.status, severity: i.severity };
}

/** Appends a timeline entry (messages are capped at 4000 characters). */
export async function addIncidentEvent(
  db: Db | Tx,
  inc: Pick<Incident, 'id' | 'organizationId'>,
  type: string,
  message: string,
  actorId: string | null,
): Promise<void> {
  await db.incidentEvent.create({
    data: {
      id: randomUUID(),
      incidentId: inc.id,
      organizationId: inc.organizationId,
      type,
      message: message.length > 4000 ? message.substring(0, 4000) : message,
      actorId,
      createdAt: new Date(),
    },
  });
}

/** Locks an incident row (FOR UPDATE) - serializes status changes between users and the detection engine. */
export async function lockIncident(tx: Tx, id: string): Promise<Incident | null> {
  await tx.$queryRaw`SELECT id FROM incidents WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.incident.findUnique({ where: { id } });
}

function csv(s: string | null): string {
  if (s == null) return '';
  let v = s;
  if (v !== '' && '=+-@\t\r'.includes(v[0]!)) v = `'${v}`; // CSV/formula injection guard
  return `"${v.replace(/"/g, '""')}"`;
}

const nz = (s: string | null) => s ?? '';

/** Published realtime events, emitted only after the surrounding transaction committed. */
type Pending = Array<[EventType, string, Record<string, unknown>]>;

export class IncidentService {
  constructor(
    private readonly prisma: Db,
    private readonly memberships: MembershipLookup,
    private readonly recovery: RecoveryService,
    private readonly audit: AuditService,
    private readonly events: EventPublisher,
  ) {}

  // =================================================================== user operations

  async search(t: Tenant, f: IncidentSearch, page: number, size: number, sort?: string): Promise<PageResponse<IncidentSummary>> {
    const statuses = statusFilter(f.state);
    const pr = pageRequest(page, size, sort, SORTS, 'firstDetectedAt,desc', 25);
    const like = f.q == null || f.q.trim() === '' ? undefined : f.q.toLowerCase().trim();
    const where = {
      organizationId: t.orgId,
      status: { in: statuses },
      ...(f.severity ? { severity: f.severity } : {}),
      ...(f.monitorId ? { monitorId: f.monitorId } : {}),
      ...(f.from || f.to ? { firstDetectedAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } } : {}),
      ...(like
        ? { OR: [{ title: { contains: like, mode: 'insensitive' as const } }, { description: { contains: like, mode: 'insensitive' as const } }] }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.incident.findMany({
        where,
        orderBy: [{ [pr.sortProperty]: pr.direction }, { id: 'asc' }],
        skip: pr.offset,
        take: pr.size,
      }),
      this.prisma.incident.count({ where }),
    ]);
    const lookups = await this.lookups(this.prisma, rows);
    return pageOf(rows, total, pr, (i) => toSummary(i, lookups));
  }

  async get(t: Tenant, id: string) {
    return this.toDetail(this.prisma, await this.load(this.prisma, t, id));
  }

  async forMonitor(t: Tenant, monitorId: string, page: number, size: number): Promise<PageResponse<IncidentSummary>> {
    const p = Math.max(0, page);
    const s = Math.min(Math.max(1, size), 100);
    const where = { monitorId, organizationId: t.orgId };
    const [rows, total] = await Promise.all([
      this.prisma.incident.findMany({ where, orderBy: [{ firstDetectedAt: 'desc' }, { id: 'asc' }], skip: p * s, take: s }),
      this.prisma.incident.count({ where }),
    ]);
    const lookups = await this.lookups(this.prisma, rows);
    return pageOf(rows, total, { page: p, size: s, offset: p * s, sortProperty: 'firstDetectedAt', direction: 'desc' }, (i) =>
      toSummary(i, lookups),
    );
  }

  async acknowledge(t: Tenant, id: string) {
    return this.mutate(t, id, async (tx, inc, pending) => {
      if (!isActive(inc.status)) throw ApiException.badRequest('Only active incidents can be acknowledged');
      const data: Partial<Incident> = {};
      if (inc.acknowledgedAt === null) {
        data.acknowledgedAt = new Date();
        data.acknowledgedBy = t.userId;
      }
      if (inc.status === 'OPEN') data.status = 'ACKNOWLEDGED';
      const updated = await tx.incident.update({ where: { id }, data: { ...data, updatedAt: new Date() } });
      await addIncidentEvent(tx, updated, 'ACKNOWLEDGED', `Acknowledged by ${t.actorLabel}`, t.userId);
      await this.audit.record(t, 'INCIDENT_ACKNOWLEDGED', 'INCIDENT', id, `#${updated.number}`, tx);
      pending.push(['INCIDENT_UPDATED', updated.organizationId, incidentPayload(updated)]);
      return updated;
    });
  }

  async assign(t: Tenant, id: string, assigneeId: string | null) {
    return this.mutate(t, id, async (tx, inc, pending) => {
      let label = 'nobody';
      if (assigneeId !== null) {
        if ((await this.memberships.roleOf(t.orgId, assigneeId)) === null) {
          throw ApiException.badRequest('Assignee must be a member of the organization');
        }
        label = (await tx.user.findUnique({ where: { id: assigneeId }, select: { email: true } }))?.email ?? assigneeId;
      }
      const updated = await tx.incident.update({ where: { id: inc.id }, data: { assigneeId, updatedAt: new Date() } });
      await addIncidentEvent(tx, updated, 'ASSIGNED', `Assigned to ${label} by ${t.actorLabel}`, t.userId);
      await this.audit.record(t, 'INCIDENT_ASSIGNED', 'INCIDENT', id, `#${updated.number} -> ${label}`, tx);
      pending.push(['INCIDENT_UPDATED', updated.organizationId, incidentPayload(updated)]);
      return updated;
    });
  }

  async comment(t: Tenant, id: string, message: string) {
    const pending: Pending = [];
    const detail = await this.prisma.$transaction(async (tx) => {
      const inc = await this.load(tx, t, id);
      await addIncidentEvent(tx, inc, 'COMMENT', message.trim(), t.userId);
      await this.audit.record(t, 'INCIDENT_COMMENTED', 'INCIDENT', id, `#${inc.number}`, tx);
      pending.push(['INCIDENT_UPDATED', inc.organizationId, incidentPayload(inc)]);
      return this.toDetail(tx, inc);
    });
    this.flush(pending);
    return detail;
  }

  async updateStatus(t: Tenant, id: string, status: IncidentStatus, note: string | null | undefined) {
    return this.mutate(t, id, async (tx, inc, pending) => {
      const from = inc.status as IncidentStatus;
      if (from === status) return inc;
      let updated: Incident;
      switch (status) {
        case 'INVESTIGATING':
        case 'ACKNOWLEDGED': {
          if (!isActive(from)) throw ApiException.badRequest('Resolved incidents cannot be reopened; a new incident will be created on failure');
          updated = await tx.incident.update({
            where: { id },
            data: {
              status,
              ...(inc.acknowledgedAt === null ? { acknowledgedAt: new Date(), acknowledgedBy: t.userId } : {}),
              updatedAt: new Date(),
            },
          });
          await addIncidentEvent(tx, updated, 'STATUS_CHANGED', `${from} → ${status} by ${t.actorLabel}${note != null ? `: ${note}` : ''}`, t.userId);
          break;
        }
        case 'RESOLVED': {
          if (!isActive(from)) throw ApiException.badRequest('Incident is not active');
          updated = await this.resolveInternal(
            tx,
            inc,
            `Manually resolved by ${t.actorLabel}${note != null && note.trim() !== '' ? `: ${note}` : ''}`,
            t.userId,
            pending,
          );
          break;
        }
        case 'CLOSED': {
          if (from !== 'RESOLVED') throw ApiException.badRequest('Only resolved incidents can be closed');
          updated = await tx.incident.update({ where: { id }, data: { status: 'CLOSED', closedAt: new Date(), updatedAt: new Date() } });
          await addIncidentEvent(tx, updated, 'CLOSED', `Closed by ${t.actorLabel}${note != null ? `: ${note}` : ''}`, t.userId);
          break;
        }
        case 'OPEN':
          throw ApiException.badRequest('Incidents cannot be manually reopened');
      }
      await this.audit.record(t, 'INCIDENT_STATUS_CHANGED', 'INCIDENT', id, `#${updated.number} ${from} -> ${status}`, tx);
      pending.push([updated.status === 'RESOLVED' ? 'INCIDENT_RESOLVED' : 'INCIDENT_UPDATED', updated.organizationId, incidentPayload(updated)]);
      return updated;
    });
  }

  /** CSV export of incidents matching the filter (max 5000 rows). The export itself is audited. */
  async exportCsv(t: Tenant, f: IncidentSearch): Promise<string> {
    const first = await this.search(t, f, 0, MAX_PAGE_SIZE, 'firstDetectedAt,desc');
    const rows = [...first.content];
    for (let p = 1; p < first.totalPages && rows.length < 5000; p++) {
      rows.push(...(await this.search(t, f, p, MAX_PAGE_SIZE, 'firstDetectedAt,desc')).content);
    }
    let out =
      'number,title,monitor,severity,status,failure_type,root_cause,first_failure_at,detected_at,resolved_at,duration_seconds,failed_checks,recovery_outcome\n';
    for (const r of rows) {
      out +=
        [
          r.number,
          csv(r.title),
          csv(r.monitorName),
          r.severity,
          r.status,
          nz(r.failureType),
          nz(r.rootCauseCategory),
          r.firstFailureAt.toISOString(),
          r.firstDetectedAt.toISOString(),
          r.resolvedAt ? r.resolvedAt.toISOString() : '',
          r.durationSeconds,
          r.failedChecks,
          nz(r.recoveryOutcome),
        ].join(',') + '\n';
    }
    await this.audit.record(t, 'INCIDENTS_EXPORTED', 'INCIDENT', null, `${rows.length} incidents`);
    return out;
  }

  // =================================================================== shared internals

  /** RESOLVED transition: timeline, recovery cancellation, system audit (automatic resolutions), realtime event. */
  async resolveInternal(tx: Tx, inc: Incident, note: string, actorId: string | null, pending: Pending): Promise<Incident> {
    const resolvedAt = new Date();
    const updated = await tx.incident.update({
      where: { id: inc.id },
      data: { status: 'RESOLVED', resolvedAt, resolutionNote: note.length > 1000 ? note.substring(0, 1000) : note, updatedAt: resolvedAt },
    });
    await addIncidentEvent(tx, updated, 'RESOLVED', `${note} (duration ${humanDuration(durationMs(updated))})`, actorId);
    await this.recovery.cancelActive(tx, inc.id, 'Incident resolved');
    if (actorId === null) {
      await this.audit.system(updated.organizationId, 'INCIDENT_RESOLVED', 'INCIDENT', updated.id, `#${updated.number} ${note}`, tx);
    }
    pending.push(['INCIDENT_RESOLVED', updated.organizationId, incidentPayload(updated)]);
    return updated;
  }

  flush(pending: Pending) {
    for (const [type, org, payload] of pending) this.events.publish(type, org, payload);
  }

  private async mutate(t: Tenant, id: string, fn: (tx: Tx, inc: Incident, pending: Pending) => Promise<Incident>) {
    const pending: Pending = [];
    const detail = await this.prisma.$transaction(async (tx) => {
      await this.load(tx, t, id); // tenant check first
      const locked = await lockIncident(tx, id);
      if (!locked) throw ApiException.notFound('Incident');
      const updated = await fn(tx, locked, pending);
      return this.toDetail(tx, updated);
    });
    this.flush(pending);
    return detail;
  }

  private async load(db: Db | Tx, t: Tenant, id: string): Promise<Incident> {
    const inc = await db.incident.findFirst({ where: { id, organizationId: t.orgId } });
    if (!inc) throw ApiException.notFound('Incident');
    return inc;
  }

  private async lookups(db: Db | Tx, list: Incident[]) {
    const monitorIds = [...new Set(list.map((i) => i.monitorId))];
    const userIds = [...new Set(list.flatMap((i) => [i.assigneeId, i.acknowledgedBy]).filter((x): x is string => x !== null))];
    const [monitors, users] = await Promise.all([
      monitorIds.length ? db.monitor.findMany({ where: { id: { in: monitorIds } }, select: { id: true, name: true } }) : [],
      userIds.length ? db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } }) : [],
    ]);
    return {
      monitorNames: new Map(monitors.map((m) => [m.id, m.name])),
      userNames: new Map(users.map((u) => [u.id, u.fullName])),
    };
  }

  async toDetail(db: Db | Tx, i: Incident) {
    const l = await this.lookups(db, [i]);
    const events = await db.incidentEvent.findMany({
      where: { incidentId: i.id, organizationId: i.organizationId },
      orderBy: { createdAt: 'asc' },
    });
    const actorIds = [...new Set(events.map((e) => e.actorId).filter((x): x is string => x !== null))];
    const actors = new Map(
      (actorIds.length ? await db.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, fullName: true } }) : []).map((u) => [
        u.id,
        u.fullName,
      ]),
    );
    return {
      incident: toSummary(i, l),
      description: i.description,
      recoveryAction: i.recoveryAction,
      resolutionNote: i.resolutionNote,
      acknowledgedAt: i.acknowledgedAt,
      acknowledgedByName: i.acknowledgedBy === null ? null : (l.userNames.get(i.acknowledgedBy) ?? null),
      timeline: events.map((e) => ({
        id: e.id,
        type: e.type,
        message: e.message,
        actorId: e.actorId,
        actorName: e.actorId === null ? 'SentinelOps' : (actors.get(e.actorId) ?? null),
        createdAt: e.createdAt,
      })),
    };
  }
}

function statusFilter(state: string | undefined): IncidentStatus[] {
  const s = state == null ? 'all' : state.toLowerCase();
  switch (s) {
    case 'active':
    case 'open':
      return ACTIVE_STATUSES;
    case 'resolved':
      return ['RESOLVED', 'CLOSED'];
    case 'all':
    case '':
      return [...INCIDENT_STATUSES];
    default: {
      const upper = state!.toUpperCase();
      if (!(INCIDENT_STATUSES as readonly string[]).includes(upper)) throw ApiException.badRequest('Unknown status filter');
      return [upper as IncidentStatus];
    }
  }
}

export function toSummary(
  i: Incident,
  l: { monitorNames: Map<string, string>; userNames: Map<string, string> },
): IncidentSummary {
  return {
    id: i.id,
    number: Number(i.number),
    monitorId: i.monitorId,
    monitorName: l.monitorNames.get(i.monitorId) ?? null,
    title: i.title,
    severity: i.severity,
    status: i.status,
    kind: i.kind,
    failureType: i.failureType,
    rootCauseCategory: i.rootCauseCategory,
    firstFailureAt: i.firstFailureAt,
    firstDetectedAt: i.firstDetectedAt,
    lastDetectedAt: i.lastDetectedAt,
    resolvedAt: i.resolvedAt,
    durationSeconds: Math.trunc(durationMs(i) / 1000),
    failedChecks: i.failedChecks,
    assigneeId: i.assigneeId,
    assigneeName: i.assigneeId === null ? null : (l.userNames.get(i.assigneeId) ?? null),
    recoveryOutcome: i.recoveryOutcome,
  };
}
