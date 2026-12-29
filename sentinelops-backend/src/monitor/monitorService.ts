import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../config/prisma.js';
import type { Monitor } from '../generated/prisma/client.js';
import { ApiException } from '../common/errors.js';
import { pageOf, pageRequest, type PageResponse } from '../common/pagination.js';
import type { AuthType, MonitorStatus } from '../db/enums.js';
import type { AuditService } from '../audit/auditService.js';
import type { AnalyticsQueries } from '../analytics/queries.js';
import { validateHeader } from '../monitoring/headers.js';
import { StatusCodeMatcher } from '../monitoring/statusCodes.js';
import type { EventPublisher } from '../realtime/eventPublisher.js';
import type { Tenant } from '../security/principal.js';
import { SsrfBlockedError, type SsrfGuard } from '../security/ssrf.js';
import type { MonitorSecrets } from './monitorSecrets.js';

const SORTS = new Set(['name', 'status', 'createdAt', 'lastCheckedAt', 'lastResponseTimeMs']);
export const MASK = '••••••';

export interface HeaderInput {
  name: string;
  value?: string | null;
}
export interface AuthInput {
  token?: string | null;
  username?: string | null;
  password?: string | null;
  headerName?: string | null;
  apiKey?: string | null;
}
export interface MonitorRequest {
  name: string;
  description?: string | null;
  url: string;
  httpMethod: string;
  postIsSafe: boolean;
  expectedStatusCodes?: string | null;
  headers?: HeaderInput[] | null;
  requestBody?: string | null;
  authType?: AuthType | null;
  auth?: AuthInput | null;
  checkIntervalSeconds: number;
  timeoutMs: number;
  expectedBodyContains?: string | null;
  expectedJsonPath?: string | null;
  expectedJsonValue?: string | null;
  maxResponseTimeMs: number;
  retryCount: number;
  retryDelayMs: number;
  followRedirects: boolean;
  region?: string | null;
  failureThreshold: number;
  recoveryThreshold: number;
  degradedThreshold: number;
  recoveryPolicyId?: string | null;
  active?: boolean | null;
}

/** Configuration fields of a monitor (what `apply` computes from a request). */
export type MonitorConfig = Pick<
  Monitor,
  | 'name'
  | 'description'
  | 'url'
  | 'httpMethod'
  | 'postIsSafe'
  | 'expectedStatusCodes'
  | 'requestHeadersEnc'
  | 'requestBody'
  | 'authType'
  | 'authConfigEnc'
  | 'checkIntervalSeconds'
  | 'timeoutMs'
  | 'expectedBodyContains'
  | 'expectedJsonPath'
  | 'expectedJsonValue'
  | 'maxResponseTimeMs'
  | 'retryCount'
  | 'retryDelayMs'
  | 'followRedirects'
  | 'region'
  | 'failureThreshold'
  | 'recoveryThreshold'
  | 'degradedThreshold'
  | 'recoveryPolicyId'
> & { active?: boolean };

export interface CheckDto {
  id: number;
  monitorId: string;
  executionId: string;
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  responseTimeMs: number | null;
  httpStatus: number | null;
  responseSize: number | null;
  result: string;
  failureType: string | null;
  errorMessage: string | null;
  workerId: string;
  region: string;
  retryCount: number;
  kind: string;
}

export function toCheckDto(c: {
  id: bigint;
  monitorId: string;
  executionId: string;
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  responseTimeMs: number | null;
  httpStatus: number | null;
  responseSize: bigint | null;
  result: string;
  failureType: string | null;
  errorMessage: string | null;
  workerId: string;
  region: string;
  retryCount: number;
  checkKind: string;
}): CheckDto {
  return {
    id: Number(c.id),
    monitorId: c.monitorId,
    executionId: c.executionId,
    startedAt: c.startedAt,
    completedAt: c.completedAt,
    durationMs: c.durationMs,
    responseTimeMs: c.responseTimeMs,
    httpStatus: c.httpStatus,
    responseSize: c.responseSize === null ? null : Number(c.responseSize),
    result: c.result,
    failureType: c.failureType,
    errorMessage: c.errorMessage,
    workerId: c.workerId,
    region: c.region,
    retryCount: c.retryCount,
    kind: c.checkKind,
  };
}

/** Strips query strings, which frequently carry tokens, before writing URLs to the audit log. */
export function safeUrl(url: string): string {
  const q = url.indexOf('?');
  return q < 0 ? url : `${url.substring(0, q)}?…`;
}

function describe(m: Pick<Monitor, 'httpMethod' | 'url' | 'checkIntervalSeconds' | 'timeoutMs' | 'failureThreshold' | 'recoveryThreshold' | 'active'>) {
  return (
    `${m.httpMethod} ${safeUrl(m.url)}, every ${m.checkIntervalSeconds}s, timeout ${m.timeoutMs}ms, ` +
    `thresholds ${m.failureThreshold}/${m.recoveryThreshold}, active=${m.active}`
  );
}

const blankToNull = (s: string | null | undefined) => (s == null || s.trim() === '' ? null : s.trim());

/** Health counters reset on pause/resume. */
const RESET_COUNTERS = { consecutiveFailures: 0, consecutiveSuccesses: 0, consecutiveSlow: 0, firstFailureAt: null } as const;

export class MonitorService {
  constructor(
    private readonly prisma: Db,
    private readonly secrets: MonitorSecrets,
    private readonly ssrf: SsrfGuard,
    private readonly audit: AuditService,
    private readonly analytics: AnalyticsQueries,
    private readonly events: EventPublisher,
  ) {}

  async list(t: Tenant, q: string | undefined, status: MonitorStatus | undefined, page: number, size: number, sort: string | undefined) {
    const pr = pageRequest(page, size, sort, SORTS, 'name,asc', 25);
    const like = q == null || q.trim() === '' ? undefined : q.toLowerCase().trim();
    const where = {
      organizationId: t.orgId,
      ...(status ? { status } : {}),
      ...(like
        ? { OR: [{ name: { contains: like, mode: 'insensitive' as const } }, { url: { contains: like, mode: 'insensitive' as const } }] }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.monitor.findMany({
        where,
        orderBy: [{ [pr.sortProperty]: pr.direction }, { id: 'asc' }],
        skip: pr.offset,
        take: pr.size,
      }),
      this.prisma.monitor.count({ where }),
    ]);
    const uptime = await this.analytics.uptimeByMonitor(
      rows.map((m) => m.id),
      new Date(Date.now() - 24 * 3_600_000),
    );
    return pageOf(rows, total, pr, (m) => ({
      id: m.id,
      name: m.name,
      url: m.url,
      httpMethod: m.httpMethod,
      status: m.status,
      active: m.active,
      flapping: m.flapping,
      checkIntervalSeconds: m.checkIntervalSeconds,
      lastCheckedAt: m.lastCheckedAt,
      lastResponseTimeMs: m.lastResponseTimeMs,
      lastStatusCode: m.lastStatusCode,
      lastFailureType: m.lastFailureType,
      uptime24h: uptime.get(m.id) ?? null,
      createdAt: m.createdAt,
    }));
  }

  async get(t: Tenant, id: string) {
    return this.toDto(await this.load(this.prisma, t, id));
  }

  async create(t: Tenant, req: MonitorRequest) {
    const m = await this.prisma.$transaction(async (tx) => {
      if (await this.nameTaken(tx, t.orgId, req.name.trim())) throw ApiException.conflict('A monitor with this name already exists');
      const cfg = await this.apply(tx, t, null, req, true);
      const active = cfg.active ?? true;
      const created = await tx.monitor.create({
        data: {
          ...cfg,
          id: randomUUID(),
          organizationId: t.orgId,
          createdBy: t.userId,
          active,
          status: active ? 'PENDING' : 'PAUSED',
          nextCheckAt: active ? new Date() : null,
        },
      });
      await this.audit.record(t, 'MONITOR_CREATED', 'MONITOR', created.id, `${created.name} -> ${created.httpMethod} ${safeUrl(created.url)}`, tx);
      return created;
    });
    this.events.publish('MONITOR_STATUS_CHANGED', t.orgId, { monitorId: m.id, status: m.status });
    return this.toDto(m);
  }

  async update(t: Tenant, id: string, req: MonitorRequest) {
    const published: Array<Record<string, unknown>> = [];
    const m = await this.prisma.$transaction(async (tx) => {
      const current = await this.load(tx, t, id);
      if (current.name !== req.name.trim() && (await this.nameTaken(tx, t.orgId, req.name.trim()))) {
        throw ApiException.conflict('A monitor with this name already exists');
      }
      const before = describe(current);
      const cfg = await this.apply(tx, t, current, req, false);
      const wasActive = current.active;
      const active = cfg.active ?? current.active;
      let lifecycle: Partial<Monitor> = {};
      if (wasActive && !active) {
        lifecycle = this.pausedState();
        published.push({ monitorId: id, status: 'PAUSED' });
      } else if (!wasActive && active) {
        lifecycle = this.resumedState();
        published.push({ monitorId: id, status: 'PENDING' });
      }
      let nextCheckAt = 'nextCheckAt' in lifecycle ? lifecycle.nextCheckAt : current.nextCheckAt;
      if (active && nextCheckAt != null && nextCheckAt.getTime() > Date.now() + cfg.checkIntervalSeconds * 1000) nextCheckAt = new Date();
      const updated = await this.optimisticUpdate(tx, current, { ...cfg, active, ...lifecycle, nextCheckAt });
      await this.audit.record(t, 'MONITOR_UPDATED', 'MONITOR', id, `before: ${before} | after: ${describe(updated)}`, tx);
      return updated;
    });
    for (const p of published) this.events.publish('MONITOR_STATUS_CHANGED', t.orgId, p);
    return this.toDto(m);
  }

  async delete(t: Tenant, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const m = await this.load(tx, t, id);
      await tx.monitor.delete({ where: { id: m.id } });
      await this.audit.record(t, 'MONITOR_DELETED', 'MONITOR', id, m.name, tx);
    });
    this.events.publish('MONITOR_STATUS_CHANGED', t.orgId, { monitorId: id, deleted: true });
  }

  async pause(t: Tenant, id: string) {
    const m = await this.prisma.$transaction(async (tx) => {
      const current = await this.load(tx, t, id);
      const updated = await this.optimisticUpdate(tx, current, this.pausedState());
      await this.audit.record(t, 'MONITOR_PAUSED', 'MONITOR', id, updated.name, tx);
      return updated;
    });
    this.events.publish('MONITOR_STATUS_CHANGED', t.orgId, { monitorId: id, status: 'PAUSED' });
    return this.toDto(m);
  }

  async resume(t: Tenant, id: string) {
    let changed = false;
    const m = await this.prisma.$transaction(async (tx) => {
      const current = await this.load(tx, t, id);
      let updated = current;
      if (!(current.active && current.status !== 'PAUSED')) {
        updated = await this.optimisticUpdate(tx, current, this.resumedState());
        changed = true;
      }
      await this.audit.record(t, 'MONITOR_RESUMED', 'MONITOR', id, updated.name, tx);
      return updated;
    });
    if (changed) this.events.publish('MONITOR_STATUS_CHANGED', t.orgId, { monitorId: id, status: 'PENDING' });
    return this.toDto(m);
  }

  async bulk(t: Tenant, ids: string[], pause: boolean) {
    const published: string[] = [];
    const count = await this.prisma.$transaction(async (tx) => {
      const list = await tx.monitor.findMany({ where: { id: { in: [...new Set(ids)] }, organizationId: t.orgId } });
      for (const m of list) {
        if (pause) {
          await this.optimisticUpdate(tx, m, this.pausedState());
          published.push(m.id);
        } else if (!(m.active && m.status !== 'PAUSED')) {
          await this.optimisticUpdate(tx, m, this.resumedState());
          published.push(m.id);
        }
      }
      await this.audit.record(t, pause ? 'MONITORS_BULK_PAUSED' : 'MONITORS_BULK_RESUMED', 'MONITOR', null, `${list.length} monitors`, tx);
      return list.length;
    });
    for (const id of published) this.events.publish('MONITOR_STATUS_CHANGED', t.orgId, { monitorId: id, status: pause ? 'PAUSED' : 'PENDING' });
    return { updated: count };
  }

  async duplicate(t: Tenant, id: string) {
    const copy = await this.prisma.$transaction(async (tx) => {
      const src = await this.load(tx, t, id);
      let name = `${src.name} (copy)`;
      let n = 2;
      while (await this.nameTaken(tx, t.orgId, name)) name = `${src.name} (copy ${n++})`;
      const created = await tx.monitor.create({
        data: {
          id: randomUUID(),
          organizationId: t.orgId,
          createdBy: t.userId,
          name: name.length > 120 ? name.substring(0, 120) : name,
          description: src.description,
          url: src.url,
          httpMethod: src.httpMethod,
          postIsSafe: src.postIsSafe,
          expectedStatusCodes: src.expectedStatusCodes,
          requestHeadersEnc: src.requestHeadersEnc,
          requestBody: src.requestBody,
          authType: src.authType,
          authConfigEnc: src.authConfigEnc,
          checkIntervalSeconds: src.checkIntervalSeconds,
          timeoutMs: src.timeoutMs,
          expectedBodyContains: src.expectedBodyContains,
          expectedJsonPath: src.expectedJsonPath,
          expectedJsonValue: src.expectedJsonValue,
          maxResponseTimeMs: src.maxResponseTimeMs,
          retryCount: src.retryCount,
          retryDelayMs: src.retryDelayMs,
          followRedirects: src.followRedirects,
          region: src.region,
          failureThreshold: src.failureThreshold,
          recoveryThreshold: src.recoveryThreshold,
          degradedThreshold: src.degradedThreshold,
          recoveryPolicyId: src.recoveryPolicyId,
          active: false,
          status: 'PAUSED',
        },
      });
      await this.audit.record(t, 'MONITOR_DUPLICATED', 'MONITOR', created.id, `from ${src.name}`, tx);
      return created;
    });
    return this.toDto(copy);
  }

  async checks(t: Tenant, id: string, page: number, size: number): Promise<PageResponse<CheckDto>> {
    await this.load(this.prisma, t, id);
    const p = Math.max(page, 0);
    const s = Math.min(Math.max(size, 1), 100);
    const where = { monitorId: id, organizationId: t.orgId };
    const [rows, total] = await Promise.all([
      this.prisma.monitorCheck.findMany({ where, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], skip: p * s, take: s }),
      this.prisma.monitorCheck.count({ where }),
    ]);
    return pageOf(rows, total, { page: p, size: s, offset: p * s, sortProperty: 'startedAt', direction: 'desc' }, toCheckDto);
  }

  /** Loads a monitor of the tenant (404 otherwise). */
  async load(db: Db | Tx, t: Tenant, id: string): Promise<Monitor> {
    const m = await db.monitor.findFirst({ where: { id, organizationId: t.orgId } });
    if (!m) throw ApiException.notFound('Monitor');
    return m;
  }

  /**
   * Validates and converts a request into monitor configuration. Secrets are write-only: omitted header values
   * and credential fields keep the stored ones (when `existing` is given and the auth type is unchanged).
   */
  async apply(db: Db | Tx, t: Tenant, existing: Pick<Monitor, 'requestHeadersEnc' | 'authConfigEnc' | 'authType'> | null, req: MonitorRequest, creating: boolean) {
    try {
      this.ssrf.validateUrl(req.url);
    } catch (e) {
      if (e instanceof SsrfBlockedError) throw ApiException.badRequest(`URL rejected: ${e.message}`);
      throw e;
    }
    const method = req.httpMethod;
    if (method === 'POST' && !req.postIsSafe) {
      throw ApiException.badRequest('POST checks must be explicitly confirmed as safe and idempotent (postIsSafe=true)');
    }
    const expected = req.expectedStatusCodes == null || req.expectedStatusCodes.trim() === '' ? '200-299' : req.expectedStatusCodes.trim();
    try {
      StatusCodeMatcher.parse(expected);
    } catch (e) {
      throw ApiException.badRequest((e as Error).message);
    }
    if (req.timeoutMs > req.checkIntervalSeconds * 1000) throw ApiException.badRequest('Timeout must be shorter than the check interval');
    if (req.expectedJsonPath != null && req.expectedJsonPath.trim() !== '' && !req.expectedJsonPath.startsWith('$')) {
      throw ApiException.badRequest('JSON path must start with $');
    }
    if (req.recoveryPolicyId != null && (await db.recoveryPolicy.count({ where: { id: req.recoveryPolicyId, organizationId: t.orgId } })) === 0) {
      throw ApiException.badRequest('Recovery policy not found');
    }
    const authType: AuthType = req.authType ?? 'NONE';

    const existingHeaders = creating || !existing ? {} : this.secrets.decryptMap(existing.requestHeadersEnc);
    const headers: Record<string, string> = {};
    for (const h of req.headers ?? []) {
      const value = h.value ?? existingHeaders[h.name];
      if (value == null) throw ApiException.badRequest(`Header ${h.name} requires a value`);
      try {
        validateHeader(h.name, value);
      } catch (e) {
        throw ApiException.badRequest((e as Error).message);
      }
      headers[h.name] = value;
    }

    const existingAuth = creating || !existing || existing.authType !== authType ? {} : this.secrets.decryptMap(existing.authConfigEnc);
    const auth: Record<string, string> = {};
    const input = req.auth ?? {};
    const put = (key: keyof AuthInput) => {
      const given = input[key];
      const v = given != null && given !== '' ? given : existingAuth[key];
      if (v == null || v.trim() === '') throw ApiException.badRequest(`Authentication field '${key}' is required`);
      auth[key] = v;
    };
    switch (authType) {
      case 'BEARER':
        put('token');
        break;
      case 'BASIC':
        put('username');
        put('password');
        break;
      case 'API_KEY':
        put('headerName');
        put('apiKey');
        try {
          validateHeader(auth.headerName, auth.apiKey);
        } catch (e) {
          throw ApiException.badRequest((e as Error).message);
        }
        break;
      case 'CUSTOM_HEADERS':
        if (Object.keys(headers).length === 0) throw ApiException.badRequest('Custom header authentication requires at least one header');
        break;
      case 'NONE':
        break;
    }

    const cfg: MonitorConfig = {
      name: req.name.trim(),
      description: req.description ?? null,
      url: req.url.trim(),
      httpMethod: method,
      postIsSafe: method === 'POST' && req.postIsSafe,
      expectedStatusCodes: expected,
      requestHeadersEnc: this.secrets.encryptMap(headers),
      requestBody: method === 'POST' ? (req.requestBody ?? null) : null,
      authType,
      authConfigEnc: this.secrets.encryptMap(auth),
      checkIntervalSeconds: req.checkIntervalSeconds,
      timeoutMs: req.timeoutMs,
      expectedBodyContains: blankToNull(req.expectedBodyContains),
      expectedJsonPath: blankToNull(req.expectedJsonPath),
      expectedJsonValue: blankToNull(req.expectedJsonValue),
      maxResponseTimeMs: req.maxResponseTimeMs,
      retryCount: method === 'POST' ? 0 : req.retryCount,
      retryDelayMs: req.retryDelayMs,
      followRedirects: req.followRedirects,
      region: req.region == null || req.region.trim() === '' ? 'default' : req.region,
      failureThreshold: req.failureThreshold,
      recoveryThreshold: req.recoveryThreshold,
      degradedThreshold: req.degradedThreshold,
      recoveryPolicyId: req.recoveryPolicyId ?? null,
    };
    if (creating || req.active != null) cfg.active = req.active == null || req.active;
    return cfg;
  }

  toDto(m: Monitor) {
    const headers = Object.keys(this.secrets.headers(m)).map((name) => ({ name, maskedValue: MASK }));
    return {
      id: m.id,
      name: m.name,
      description: m.description,
      url: m.url,
      httpMethod: m.httpMethod,
      postIsSafe: m.postIsSafe,
      expectedStatusCodes: m.expectedStatusCodes,
      headers,
      requestBody: m.requestBody,
      authType: m.authType,
      authConfigured: m.authConfigEnc !== null,
      authHint: this.secrets.authHint(m),
      checkIntervalSeconds: m.checkIntervalSeconds,
      timeoutMs: m.timeoutMs,
      expectedBodyContains: m.expectedBodyContains,
      expectedJsonPath: m.expectedJsonPath,
      expectedJsonValue: m.expectedJsonValue,
      maxResponseTimeMs: m.maxResponseTimeMs,
      retryCount: m.retryCount,
      retryDelayMs: m.retryDelayMs,
      followRedirects: m.followRedirects,
      region: m.region,
      failureThreshold: m.failureThreshold,
      recoveryThreshold: m.recoveryThreshold,
      degradedThreshold: m.degradedThreshold,
      recoveryPolicyId: m.recoveryPolicyId,
      active: m.active,
      status: m.status,
      flapping: m.flapping,
      consecutiveFailures: m.consecutiveFailures,
      consecutiveSuccesses: m.consecutiveSuccesses,
      lastFailureType: m.lastFailureType,
      lastCheckedAt: m.lastCheckedAt,
      lastResponseTimeMs: m.lastResponseTimeMs,
      lastStatusCode: m.lastStatusCode,
      lastStatusChangeAt: m.lastStatusChangeAt,
      nextCheckAt: m.nextCheckAt,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }

  private pausedState(): Partial<Monitor> {
    return { active: false, status: 'PAUSED', nextCheckAt: null, lastStatusChangeAt: new Date(), ...RESET_COUNTERS };
  }

  private resumedState(): Partial<Monitor> {
    const now = new Date();
    return { active: true, status: 'PENDING', flapping: false, nextCheckAt: now, lastStatusChangeAt: now, ...RESET_COUNTERS };
  }

  /**
   * JPA `@Version` semantics: the write only applies if nobody (API node or worker) changed the row since it was
   * read; otherwise 409 CONCURRENT_MODIFICATION and the client retries.
   */
  private async optimisticUpdate(tx: Tx, current: Monitor, data: Partial<Monitor>): Promise<Monitor> {
    const { id: _id, organizationId: _org, version: _v, createdAt: _c, updatedAt: _u, ...rest } = data;
    const res = await tx.monitor.updateMany({
      where: { id: current.id, version: current.version },
      data: { ...rest, version: { increment: 1 }, updatedAt: new Date() },
    });
    if (res.count === 0) throw new ApiException(409, 'CONCURRENT_MODIFICATION', 'The resource was modified concurrently, retry');
    return (await tx.monitor.findUnique({ where: { id: current.id } }))!;
  }

  private async nameTaken(db: Db | Tx, orgId: string, name: string) {
    return (await db.monitor.count({ where: { organizationId: orgId, name } })) > 0;
  }
}
