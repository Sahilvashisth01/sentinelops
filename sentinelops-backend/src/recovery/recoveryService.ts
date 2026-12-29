import type { EventPublisher } from '../realtime/eventPublisher.js';
import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../config/prisma.js';
import type { Incident, Monitor, RecoveryExecution, RecoveryPolicy } from '../generated/prisma/client.js';
import { ApiException } from '../common/errors.js';
import type { CryptoService } from '../common/crypto.js';
import { pageOf, type PageResponse } from '../common/pagination.js';
import { ACTIVE_RECOVERY_STATUSES, severityAtLeast, type RecoveryActionType, type RecoveryExecutionStatus, type Severity } from '../db/enums.js';
import type { AuditService } from '../audit/auditService.js';
import { num } from '../analytics/queries.js';
import type { Tenant } from '../security/principal.js';
import { SsrfBlockedError, type SsrfGuard } from '../security/ssrf.js';

export interface PolicyRequest {
  name: string;
  description?: string | null;
  enabled?: boolean | null;
  minSeverity?: Severity | null;
  actions: RecoveryActionType[];
  initialDelaySeconds: number;
  maxAttempts: number;
  backoffBaseSeconds: number;
  backoffMultiplier: number;
  maxBackoffSeconds: number;
  cooldownSeconds: number;
  actionTimeoutSeconds: number;
  verificationChecks: number;
  verificationDelaySeconds: number;
  requiresApproval: boolean;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  webhookIdempotent: boolean;
  escalateOnFailure?: boolean | null;
}

export interface RecoveryStats {
  total: number;
  succeeded: number;
  failed: number;
  escalated: number;
  active: number;
  successRate: number | null;
  avgAttempts: number | null;
  avgDurationSeconds: number | null;
}

export function actionList(p: Pick<RecoveryPolicy, 'actions'>): RecoveryActionType[] {
  if (!p.actions || p.actions.trim() === '') return [];
  return p.actions.split(',').map((a) => a.trim() as RecoveryActionType);
}

/** Delay before attempt n (1-based): base * multiplier^(n-1), capped. Jitter is applied by the engine. */
export function backoffSecondsForAttempt(p: Pick<RecoveryPolicy, 'backoffBaseSeconds' | 'backoffMultiplier' | 'maxBackoffSeconds'>, attempt: number) {
  const raw = p.backoffBaseSeconds * Math.pow(Number(p.backoffMultiplier), Math.max(0, attempt - 1));
  return Math.trunc(Math.min(raw, p.maxBackoffSeconds));
}

/** Recovery policy management and creation / approval / cancellation of recovery executions. */
export class RecoveryService {
  constructor(
    private readonly prisma: Db,
    private readonly crypto: CryptoService,
    private readonly ssrf: SsrfGuard,
    private readonly audit: AuditService,
    private readonly events?: EventPublisher,
  ) {}

  // ------------------------------------------------------------------ policies

  async listPolicies(t: Tenant) {
    const counts = await this.prisma.$queryRaw<{ id: string; c: bigint }[]>`
      SELECT recovery_policy_id::text AS id, count(*) AS c FROM monitors
       WHERE organization_id = ${t.orgId}::uuid AND recovery_policy_id IS NOT NULL GROUP BY 1`;
    const byId = new Map(counts.map((c) => [c.id, Number(c.c)]));
    const policies = await this.prisma.recoveryPolicy.findMany({ where: { organizationId: t.orgId }, orderBy: { name: 'asc' } });
    return policies.map((p) => this.toDto(p, byId.get(p.id) ?? 0));
  }

  async getPolicy(t: Tenant, id: string) {
    return this.toDto(await this.load(this.prisma, t, id), 0);
  }

  async createPolicy(t: Tenant, req: PolicyRequest) {
    const p = await this.prisma.$transaction(async (tx) => {
      const created = await tx.recoveryPolicy.create({ data: { id: randomUUID(), organizationId: t.orgId, ...this.apply(req) } });
      await this.audit.record(t, 'RECOVERY_POLICY_CREATED', 'RECOVERY_POLICY', created.id, `${created.name} actions=${created.actions}`, tx);
      return created;
    });
    return this.toDto(p, 0);
  }

  async updatePolicy(t: Tenant, id: string, req: PolicyRequest) {
    const p = await this.prisma.$transaction(async (tx) => {
      await this.load(tx, t, id);
      const updated = await tx.recoveryPolicy.update({ where: { id }, data: { ...this.apply(req), updatedAt: new Date() } });
      await this.audit.record(t, 'RECOVERY_POLICY_UPDATED', 'RECOVERY_POLICY', id, `${updated.name} actions=${updated.actions}`, tx);
      return updated;
    });
    return this.toDto(p, 0);
  }

  async deletePolicy(t: Tenant, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const p = await this.load(tx, t, id);
      await tx.recoveryPolicy.delete({ where: { id } });
      await this.audit.record(t, 'RECOVERY_POLICY_DELETED', 'RECOVERY_POLICY', id, p.name, tx);
    });
  }

  private apply(req: PolicyRequest) {
    const actions = [...new Set(req.actions)];
    const url = req.webhookUrl == null || req.webhookUrl.trim() === '' ? null : req.webhookUrl.trim();
    if (actions.includes('WEBHOOK') && url === null) throw ApiException.badRequest('A webhook URL is required for the WEBHOOK action');
    if (url !== null) {
      try {
        this.ssrf.validateUrl(url);
      } catch (e) {
        if (e instanceof SsrfBlockedError) throw ApiException.badRequest(`Webhook URL rejected: ${e.message}`);
        throw e;
      }
    }
    if (req.maxBackoffSeconds < req.backoffBaseSeconds) throw ApiException.badRequest('maxBackoffSeconds must be >= backoffBaseSeconds');
    return {
      name: req.name.trim(),
      description: req.description ?? null,
      ...(req.enabled != null ? { enabled: req.enabled } : {}),
      ...(req.minSeverity != null ? { minSeverity: req.minSeverity } : {}),
      actions: actions.join(','),
      initialDelaySeconds: req.initialDelaySeconds,
      maxAttempts: req.maxAttempts,
      backoffBaseSeconds: req.backoffBaseSeconds,
      backoffMultiplier: req.backoffMultiplier,
      maxBackoffSeconds: req.maxBackoffSeconds,
      cooldownSeconds: req.cooldownSeconds,
      actionTimeoutSeconds: req.actionTimeoutSeconds,
      verificationChecks: req.verificationChecks,
      verificationDelaySeconds: req.verificationDelaySeconds,
      requiresApproval: req.requiresApproval,
      webhookUrl: url,
      ...(req.webhookSecret != null ? { webhookSecretEnc: req.webhookSecret.trim() === '' ? null : this.crypto.encrypt(req.webhookSecret) } : {}),
      webhookIdempotent: req.webhookIdempotent,
      ...(req.escalateOnFailure != null ? { escalateOnFailure: req.escalateOnFailure } : {}),
    };
  }

  // ------------------------------------------------------------------ executions

  /**
   * Schedules the monitor's recovery policy for a newly opened (or DEGRADED->DOWN upgraded) incident. Runs inside the
   * incident transaction. Duplicate prevention: one active execution per incident (checked here and enforced by the
   * partial unique index ux_recovery_active_incident). Policies requiring approval wait in PENDING_APPROVAL until an
   * ADMIN approves them; nothing runs without either an enabled policy or that approval.
   */
  async onIncidentOpened(tx: Tx, incident: Pick<Incident, 'id' | 'organizationId' | 'severity'>, monitor: Pick<Monitor, 'id' | 'organizationId' | 'recoveryPolicyId'>) {
    if (monitor.recoveryPolicyId === null) return;
    const policy = await tx.recoveryPolicy.findFirst({ where: { id: monitor.recoveryPolicyId, organizationId: monitor.organizationId } });
    if (!policy || !policy.enabled) return;
    const timeline = (message: string) =>
      tx.incidentEvent.create({
        data: { id: randomUUID(), incidentId: incident.id, organizationId: incident.organizationId, type: 'RECOVERY', message, createdAt: new Date() },
      });
    if (!severityAtLeast(incident.severity, policy.minSeverity)) {
      await timeline(`Recovery policy '${policy.name}' not triggered: severity ${incident.severity} is below ${policy.minSeverity}`);
      return;
    }
    const active = await tx.recoveryExecution.count({ where: { incidentId: incident.id, status: { in: [...ACTIVE_RECOVERY_STATUSES] } } });
    if (active > 0) return;
    const last = await tx.recoveryExecution.aggregate({ where: { monitorId: monitor.id, finishedAt: { not: null } }, _max: { finishedAt: true } });
    const lastFinished = last._max.finishedAt;
    const now = new Date();
    if (lastFinished && policy.cooldownSeconds > 0 && lastFinished.getTime() + policy.cooldownSeconds * 1000 > now.getTime()) {
      const until = new Date(lastFinished.getTime() + policy.cooldownSeconds * 1000).toISOString();
      await timeline(`Automated recovery skipped: policy cooldown active until ${until}`);
      return;
    }
    if (policy.requiresApproval) await timeline(`Recovery policy '${policy.name}' is waiting for manual approval`);
    else await timeline(`Recovery policy '${policy.name}' scheduled in ${policy.initialDelaySeconds}s (${policy.actions})`);
    await tx.recoveryExecution.create({
      data: {
        id: randomUUID(),
        organizationId: incident.organizationId,
        incidentId: incident.id,
        monitorId: monitor.id,
        policyId: policy.id,
        maxAttempts: policy.maxAttempts,
        phase: 'ACTION',
        status: policy.requiresApproval ? 'PENDING_APPROVAL' : 'SCHEDULED',
        nextRunAt: policy.requiresApproval ? null : new Date(now.getTime() + policy.initialDelaySeconds * 1000),
        createdAt: now,
        updatedAt: now,
      },
    });
    await tx.incident.update({ where: { id: incident.id }, data: { recoveryAction: policy.actions } });
  }

  /** Cancels not-yet-running executions of an incident (runs inside the caller's transaction). */
  async cancelActive(tx: Tx, incidentId: string, reason: string): Promise<void> {
    await tx.recoveryExecution.updateMany({
      where: { incidentId, status: { in: ['PENDING_APPROVAL', 'SCHEDULED'] } },
      data: { status: 'CANCELLED', finishedAt: new Date(), outcomeMessage: reason, updatedAt: new Date() },
    });
  }

  async approve(t: Tenant, id: string) {
    return this.decide(t, id, true);
  }

  async reject(t: Tenant, id: string) {
    return this.decide(t, id, false);
  }

  private async decide(t: Tenant, id: string, approve: boolean) {
    const dto = await this.prisma.$transaction(async (tx) => {
      const found = await tx.recoveryExecution.findFirst({ where: { id, organizationId: t.orgId } });
      if (!found) throw ApiException.notFound('Recovery execution');
      // Lock + re-check so that an approval racing with a rejection (or a double click) applies only once.
      await tx.$queryRaw`SELECT id FROM recovery_executions WHERE id = ${id}::uuid FOR UPDATE`;
      const e = (await tx.recoveryExecution.findUnique({ where: { id } }))!;
      if (e.status !== 'PENDING_APPROVAL') throw ApiException.badRequest('Execution is not awaiting approval');
      const now = new Date();
      const updated = await tx.recoveryExecution.update({
        where: { id },
        data: approve
          ? { status: 'SCHEDULED', approvedBy: t.userId, nextRunAt: now, updatedAt: now }
          : { status: 'REJECTED', finishedAt: now, outcomeMessage: `Rejected by ${t.actorLabel}`, updatedAt: now },
      });
      const incident = await tx.incident.findUnique({ where: { id: e.incidentId } });
      if (incident) {
        await tx.incidentEvent.create({
          data: {
            id: randomUUID(),
            incidentId: incident.id,
            organizationId: incident.organizationId,
            type: 'RECOVERY',
            message: `Recovery ${approve ? 'approved' : 'rejected'} by ${t.actorLabel}`,
            createdAt: now,
          },
        });
      }
      await this.audit.record(t, approve ? 'RECOVERY_APPROVED' : 'RECOVERY_REJECTED', 'RECOVERY_EXECUTION', id, null, tx);
      return (await this.toExecutionDtos(tx, [updated]))[0]!;
    });
    // Published after the commit (a rejected/rolled-back decision never produces an event).
    this.events?.publish('RECOVERY_UPDATED', t.orgId, { executionId: id, status: approve ? 'SCHEDULED' : 'REJECTED' });
    return dto;
  }

  async listExecutions(
    t: Tenant,
    f: { status?: RecoveryExecutionStatus; policyId?: string; monitorId?: string },
    page: number,
    size: number,
  ): Promise<PageResponse<unknown>> {
    const p = Math.max(0, page);
    const s = Math.min(Math.max(1, size), 100);
    const where = {
      organizationId: t.orgId,
      ...(f.status ? { status: f.status } : {}),
      ...(f.policyId ? { policyId: f.policyId } : {}),
      ...(f.monitorId ? { monitorId: f.monitorId } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.recoveryExecution.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: p * s, take: s }),
      this.prisma.recoveryExecution.count({ where }),
    ]);
    const dtos = await this.toExecutionDtos(this.prisma, rows);
    return pageOf(dtos, total, { page: p, size: s, offset: p * s, sortProperty: 'createdAt', direction: 'desc' }, (d) => d);
  }

  async forIncident(t: Tenant, incidentId: string) {
    const inc = await this.prisma.incident.findFirst({ where: { id: incidentId, organizationId: t.orgId }, select: { id: true } });
    if (!inc) throw ApiException.notFound('Incident');
    const rows = await this.prisma.recoveryExecution.findMany({ where: { incidentId }, orderBy: { createdAt: 'desc' } });
    return this.toExecutionDtos(this.prisma, rows);
  }

  async stats(t: Tenant, from: Date): Promise<RecoveryStats> {
    const [row] = await this.prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT count(*) AS total,
             count(*) FILTER (WHERE status = 'SUCCEEDED') AS succeeded,
             count(*) FILTER (WHERE status = 'FAILED') AS failed,
             count(*) FILTER (WHERE status = 'ESCALATED') AS escalated,
             count(*) FILTER (WHERE status IN ('PENDING_APPROVAL','SCHEDULED','RUNNING')) AS active,
             (avg(attempt) FILTER (WHERE finished_at IS NOT NULL AND attempt > 0))::float8 AS avg_attempts,
             (avg(extract(epoch FROM finished_at - started_at)) FILTER (WHERE status = 'SUCCEEDED'))::float8 AS avg_duration
        FROM recovery_executions WHERE organization_id = ${t.orgId}::uuid AND created_at >= ${from}`;
    const succeeded = num(row?.succeeded) ?? 0;
    const failed = num(row?.failed) ?? 0;
    const escalated = num(row?.escalated) ?? 0;
    const finished = succeeded + failed + escalated;
    return {
      total: num(row?.total) ?? 0,
      succeeded,
      failed,
      escalated,
      active: num(row?.active) ?? 0,
      successRate: finished === 0 ? null : succeeded / finished,
      avgAttempts: num(row?.avg_attempts),
      avgDurationSeconds: num(row?.avg_duration),
    };
  }

  async toExecutionDtos(db: Db | Tx, list: RecoveryExecution[]) {
    if (list.length === 0) return [];
    const ids = list.map((e) => e.id);
    const monitorIds = [...new Set(list.map((e) => e.monitorId))];
    const policyIds = [...new Set(list.map((e) => e.policyId).filter((x): x is string => x !== null))];
    const incidentIds = [...new Set(list.map((e) => e.incidentId))];
    const [steps, monitors, policies, incidents] = await Promise.all([
      db.recoveryStep.findMany({ where: { executionId: { in: ids } }, orderBy: { createdAt: 'asc' } }),
      db.monitor.findMany({ where: { id: { in: monitorIds } }, select: { id: true, name: true } }),
      policyIds.length ? db.recoveryPolicy.findMany({ where: { id: { in: policyIds } }, select: { id: true, name: true } }) : [],
      db.incident.findMany({ where: { id: { in: incidentIds } }, select: { id: true, number: true } }),
    ]);
    const monitorNames = new Map(monitors.map((m) => [m.id, m.name]));
    const policyNames = new Map(policies.map((p) => [p.id, p.name]));
    const numbers = new Map(incidents.map((i) => [i.id, Number(i.number)]));
    return list.map((e) => ({
      id: e.id,
      incidentId: e.incidentId,
      incidentNumber: numbers.get(e.incidentId) ?? 0,
      monitorId: e.monitorId,
      monitorName: monitorNames.get(e.monitorId) ?? null,
      policyId: e.policyId,
      policyName: e.policyId === null ? null : (policyNames.get(e.policyId) ?? null),
      status: e.status,
      phase: e.phase,
      attempt: e.attempt,
      maxAttempts: e.maxAttempts,
      nextRunAt: e.nextRunAt,
      startedAt: e.startedAt,
      finishedAt: e.finishedAt,
      durationSeconds: e.startedAt && e.finishedAt ? Math.trunc((e.finishedAt.getTime() - e.startedAt.getTime()) / 1000) : null,
      outcomeMessage: e.outcomeMessage,
      createdAt: e.createdAt,
      steps: steps
        .filter((s) => s.executionId === e.id)
        .map((s) => ({ id: s.id, attempt: s.attempt, action: s.action, status: s.status, detail: s.detail, durationMs: s.durationMs, createdAt: s.createdAt })),
    }));
  }

  async load(db: Db | Tx, t: Tenant, id: string): Promise<RecoveryPolicy> {
    const p = await db.recoveryPolicy.findFirst({ where: { id, organizationId: t.orgId } });
    if (!p) throw ApiException.notFound('Recovery policy');
    return p;
  }

  toDto(p: RecoveryPolicy, monitorCount: number) {
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      enabled: p.enabled,
      minSeverity: p.minSeverity,
      actions: actionList(p),
      initialDelaySeconds: p.initialDelaySeconds,
      maxAttempts: p.maxAttempts,
      backoffBaseSeconds: p.backoffBaseSeconds,
      backoffMultiplier: Number(p.backoffMultiplier),
      maxBackoffSeconds: p.maxBackoffSeconds,
      cooldownSeconds: p.cooldownSeconds,
      actionTimeoutSeconds: p.actionTimeoutSeconds,
      verificationChecks: p.verificationChecks,
      verificationDelaySeconds: p.verificationDelaySeconds,
      requiresApproval: p.requiresApproval,
      webhookUrl: p.webhookUrl,
      webhookSecretConfigured: p.webhookSecretEnc !== null,
      webhookIdempotent: p.webhookIdempotent,
      escalateOnFailure: p.escalateOnFailure,
      monitorCount,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }
}
