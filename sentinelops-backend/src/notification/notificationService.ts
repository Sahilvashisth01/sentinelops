import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../config/prisma.js';
import type { NotificationChannel, NotificationEvent } from '../generated/prisma/client.js';
import { ApiException } from '../common/errors.js';
import type { CryptoService } from '../common/crypto.js';
import { pageOf } from '../common/pagination.js';
import type { ChannelType, NotificationStatus, Severity } from '../db/enums.js';
import type { AuditService } from '../audit/auditService.js';
import type { Tenant } from '../security/principal.js';
import { SsrfBlockedError, type SsrfGuard } from '../security/ssrf.js';

/** Decrypted channel configuration. Never serialized to API responses. */
export interface ChannelConfig {
  recipients?: string[];
  webhookUrl?: string;
  secret?: string;
}

export interface ChannelRequest {
  name: string;
  type: ChannelType;
  config?: { recipients?: string[] | null; webhookUrl?: string | null; secret?: string | null } | null;
  minSeverity?: Severity | null;
  monitorIds?: string[] | null;
  notifyOnOpen?: boolean | null;
  notifyOnResolve?: boolean | null;
  notifyOnEscalation?: boolean | null;
  cooldownSeconds?: number | null;
  enabled?: boolean | null;
}

export function monitorIdList(c: Pick<NotificationChannel, 'monitorIds'>): string[] {
  if (c.monitorIds == null || c.monitorIds.trim() === '') return [];
  return [...new Set(c.monitorIds.split(',').map((s) => s.trim().toLowerCase()))];
}

export function routes(c: Pick<NotificationChannel, 'monitorIds'>, monitorId: string): boolean {
  const ids = monitorIdList(c);
  return ids.length === 0 || ids.includes(monitorId);
}

function hint(type: ChannelType, cfg: ChannelConfig): string {
  switch (type) {
    case 'EMAIL':
      return cfg.recipients![0]! + (cfg.recipients!.length > 1 ? ` +${cfg.recipients!.length - 1}` : '');
    case 'SLACK':
      return `hooks.slack.com/…${cfg.webhookUrl!.substring(Math.max(0, cfg.webhookUrl!.length - 4))}`;
    case 'WEBHOOK': {
      const u = new URL(cfg.webhookUrl!);
      return `${u.protocol.replace(':', '')}://${u.hostname}/…${cfg.secret != null ? ' (signed)' : ''}`;
    }
  }
}

/**
 * Alert channel management, delivery history and the in-app inbox. Delivery itself (fan-out, retries, circuit
 * breakers, senders) is added on top by the notification engine.
 */
export class NotificationService {
  constructor(
    protected readonly prisma: Db,
    protected readonly crypto: CryptoService,
    protected readonly ssrf: SsrfGuard,
    protected readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ channel management

  async list(t: Tenant) {
    const rows = await this.prisma.notificationChannel.findMany({ where: { organizationId: t.orgId }, orderBy: { name: 'asc' } });
    return rows.map((c) => this.toDto(c));
  }

  async create(t: Tenant, req: ChannelRequest) {
    const c = await this.prisma.$transaction(async (tx) => {
      if (await this.nameTaken(tx, t.orgId, req.name.trim())) throw ApiException.conflict('A channel with this name already exists');
      const created = await tx.notificationChannel.create({
        data: { id: randomUUID(), organizationId: t.orgId, type: req.type, ...(await this.apply(tx, t, req, null)) },
      });
      await this.audit.record(t, 'ALERT_CHANNEL_CREATED', 'ALERT_CHANNEL', created.id, `${created.name} (${created.type})`, tx);
      return created;
    });
    return this.toDto(c);
  }

  async update(t: Tenant, id: string, req: ChannelRequest) {
    const c = await this.prisma.$transaction(async (tx) => {
      const current = await this.load(tx, t, id);
      if (req.type !== current.type) throw ApiException.badRequest('Channel type cannot be changed');
      if (current.name !== req.name.trim() && (await this.nameTaken(tx, t.orgId, req.name.trim()))) {
        throw ApiException.conflict('A channel with this name already exists');
      }
      const updated = await tx.notificationChannel.update({
        where: { id },
        data: { ...(await this.apply(tx, t, req, this.config(current))), updatedAt: new Date() },
      });
      await this.audit.record(t, 'ALERT_CHANNEL_UPDATED', 'ALERT_CHANNEL', id, updated.name, tx);
      return updated;
    });
    return this.toDto(c);
  }

  async delete(t: Tenant, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const c = await this.load(tx, t, id);
      await tx.notificationChannel.delete({ where: { id } });
      await this.audit.record(t, 'ALERT_CHANNEL_DELETED', 'ALERT_CHANNEL', id, c.name, tx);
    });
  }

  async history(t: Tenant, channelId: string | undefined, status: NotificationStatus | undefined, page: number, size: number) {
    const names = new Map(
      (await this.prisma.notificationChannel.findMany({ where: { organizationId: t.orgId }, select: { id: true, name: true } })).map((c) => [c.id, c.name]),
    );
    const p = Math.max(0, page);
    const s = Math.min(Math.max(1, size), 100);
    const where = { organizationId: t.orgId, ...(channelId ? { channelId } : {}), ...(status ? { status } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.notificationEvent.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: p * s, take: s }),
      this.prisma.notificationEvent.count({ where }),
    ]);
    return pageOf(rows, total, { page: p, size: s, offset: p * s, sortProperty: 'createdAt', direction: 'desc' }, (e: NotificationEvent) => ({
      id: e.id,
      channelId: e.channelId,
      channelName: e.channelId === null ? null : (names.get(e.channelId) ?? null),
      incidentId: e.incidentId,
      monitorId: e.monitorId,
      eventType: e.eventType,
      subject: e.subject,
      severity: e.severity,
      status: e.status,
      attempts: e.attempts,
      maxAttempts: e.maxAttempts,
      nextAttemptAt: e.nextAttemptAt,
      lastError: e.lastError,
      sentAt: e.sentAt,
      createdAt: e.createdAt,
    }));
  }

  /** Manual retry of a failed delivery. */
  async retry(t: Tenant, deliveryId: string) {
    await this.prisma.$transaction(async (tx) => {
      const e = await tx.notificationEvent.findFirst({ where: { id: deliveryId, organizationId: t.orgId } });
      if (!e) throw ApiException.notFound('Delivery');
      if (e.status !== 'FAILED') throw ApiException.badRequest('Only failed deliveries can be retried');
      // Conditional update: a concurrent retry/dispatch that already moved the row is not overwritten.
      const res = await tx.notificationEvent.updateMany({
        where: { id: e.id, status: 'FAILED' },
        data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date() },
      });
      if (res.count === 0) throw ApiException.badRequest('Only failed deliveries can be retried');
      await this.audit.record(t, 'ALERT_RETRY_REQUESTED', 'ALERT_DELIVERY', deliveryId, e.subject, tx);
    });
  }

  // ------------------------------------------------------------------ in-app inbox

  async inbox(t: Tenant, size: number) {
    if (t.userId === null) return { items: [], unread: 0 };
    const where = { userId: t.userId, organizationId: t.orgId };
    const [items, unread] = await Promise.all([
      this.prisma.inAppNotification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: Math.min(Math.max(size, 1), 100) }),
      this.prisma.inAppNotification.count({ where: { ...where, readAt: null } }),
    ]);
    return {
      items: items.map((n) => ({ id: n.id, title: n.title, body: n.body, severity: n.severity, link: n.link, readAt: n.readAt, createdAt: n.createdAt })),
      unread,
    };
  }

  async markRead(t: Tenant, id: string) {
    if (t.userId === null) return;
    await this.prisma.inAppNotification.updateMany({ where: { id, userId: t.userId, organizationId: t.orgId, readAt: null }, data: { readAt: new Date() } });
  }

  async markAllRead(t: Tenant) {
    if (t.userId === null) return;
    await this.prisma.inAppNotification.updateMany({ where: { userId: t.userId, organizationId: t.orgId, readAt: null }, data: { readAt: new Date() } });
  }

  // ------------------------------------------------------------------ helpers

  private async apply(db: Db | Tx, t: Tenant, req: ChannelRequest, existing: ChannelConfig | null) {
    const input = req.config ?? undefined;
    let cfg: ChannelConfig;
    switch (req.type) {
      case 'EMAIL': {
        const recipients = input?.recipients != null && input.recipients.length > 0 ? input.recipients : (existing?.recipients ?? null);
        if (recipients == null || recipients.length === 0) throw ApiException.badRequest('At least one recipient is required');
        cfg = { recipients: recipients.map((r) => r.trim()) };
        break;
      }
      case 'SLACK': {
        const url = input?.webhookUrl != null && input.webhookUrl.trim() !== '' ? input.webhookUrl.trim() : (existing?.webhookUrl ?? null);
        if (url == null) throw ApiException.badRequest('Slack webhook URL is required');
        if (!url.startsWith('https://hooks.slack.com/')) throw ApiException.badRequest('Slack webhook URL must start with https://hooks.slack.com/');
        this.validateUrl(url);
        cfg = { webhookUrl: url };
        break;
      }
      case 'WEBHOOK': {
        const url = input?.webhookUrl != null && input.webhookUrl.trim() !== '' ? input.webhookUrl.trim() : (existing?.webhookUrl ?? null);
        if (url == null) throw ApiException.badRequest('Webhook URL is required');
        this.validateUrl(url);
        const secret = input?.secret != null ? (input.secret.trim() === '' ? undefined : input.secret) : existing?.secret;
        cfg = { webhookUrl: url, ...(secret != null ? { secret } : {}) };
        break;
      }
    }
    let monitorIds: string | null = null;
    if (req.monitorIds != null && req.monitorIds.length > 0) {
      const unique = [...new Set(req.monitorIds)];
      const owned = await db.monitor.count({ where: { id: { in: unique }, organizationId: t.orgId } });
      if (owned !== unique.length) throw ApiException.badRequest('Unknown monitor in routing list');
      monitorIds = req.monitorIds.join(',');
    }
    return {
      name: req.name.trim(),
      configEnc: this.crypto.encrypt(JSON.stringify(cfg)),
      configHint: hint(req.type, cfg),
      monitorIds,
      ...(req.minSeverity != null ? { minSeverity: req.minSeverity } : {}),
      ...(req.notifyOnOpen != null ? { notifyOnOpen: req.notifyOnOpen } : {}),
      ...(req.notifyOnResolve != null ? { notifyOnResolve: req.notifyOnResolve } : {}),
      ...(req.notifyOnEscalation != null ? { notifyOnEscalation: req.notifyOnEscalation } : {}),
      ...(req.cooldownSeconds != null ? { cooldownSeconds: req.cooldownSeconds } : {}),
      ...(req.enabled != null ? { enabled: req.enabled } : {}),
    };
  }

  private validateUrl(url: string) {
    try {
      this.ssrf.validateUrl(url);
    } catch (e) {
      if (e instanceof SsrfBlockedError) throw ApiException.badRequest(`URL rejected: ${e.message}`);
      throw e;
    }
  }

  config(c: Pick<NotificationChannel, 'configEnc'>): ChannelConfig {
    try {
      const raw = JSON.parse(this.crypto.decrypt(c.configEnc)) as Record<string, unknown>;
      const cfg: ChannelConfig = {};
      if (Array.isArray(raw.recipients)) cfg.recipients = raw.recipients.filter((x): x is string => typeof x === 'string');
      if (typeof raw.webhookUrl === 'string') cfg.webhookUrl = raw.webhookUrl;
      if (typeof raw.secret === 'string') cfg.secret = raw.secret;
      return cfg;
    } catch (e) {
      throw new Error('Could not decrypt channel config', { cause: e });
    }
  }

  protected async load(db: Db | Tx, t: Tenant, id: string): Promise<NotificationChannel> {
    const c = await db.notificationChannel.findFirst({ where: { id, organizationId: t.orgId } });
    if (!c) throw ApiException.notFound('Alert channel');
    return c;
  }

  private async nameTaken(db: Db | Tx, orgId: string, name: string) {
    return (await db.notificationChannel.count({ where: { organizationId: orgId, name } })) > 0;
  }

  toDto(c: NotificationChannel) {
    return {
      id: c.id,
      name: c.name,
      type: c.type,
      configHint: c.configHint,
      minSeverity: c.minSeverity,
      monitorIds: monitorIdList(c),
      notifyOnOpen: c.notifyOnOpen,
      notifyOnResolve: c.notifyOnResolve,
      notifyOnEscalation: c.notifyOnEscalation,
      cooldownSeconds: c.cooldownSeconds,
      enabled: c.enabled,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  }
}
