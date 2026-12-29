import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Db, Tx } from '../config/prisma.js';
import type { Incident, StatusPage, StatusPageAnnouncement } from '../generated/prisma/client.js';
import { getLogger } from '../config/logger.js';
import { ApiException } from '../common/errors.js';
import type { AuditService } from '../audit/auditService.js';
import type { AnalyticsQueries } from '../analytics/queries.js';
import { isActive } from '../incident/incidentService.js';
import { isInMaintenance } from '../maintenance/maintenance.js';
import type { Tenant } from '../security/principal.js';

const log = getLogger('status-pages');
const CACHE_TTL_SECONDS = 15;
const DAY_MS = 86_400_000;
const cacheKey = (slug: string) => `sentinel:public-status:${slug}`;

export interface PageRequest {
  title: string;
  slug: string;
  description?: string | null;
  published?: boolean | null;
  components?: Array<{ monitorId: string; displayName: string }> | null;
}

export interface AnnouncementRequest {
  kind: string;
  title: string;
  body: string;
  startsAt?: Date | null;
  endsAt?: Date | null;
}

const toAnnouncement = (a: StatusPageAnnouncement) => ({ id: a.id, kind: a.kind, title: a.title, body: a.body, startsAt: a.startsAt, endsAt: a.endsAt });

function toPublicIncident(i: Incident, names: Map<string, string>) {
  const name = names.get(i.monitorId) ?? 'A service';
  return {
    title: i.kind === 'DOWN' ? `${name} outage` : `${name} performance degradation`,
    status: isActive(i.status) ? 'INVESTIGATING' : 'RESOLVED',
    impact: i.severity === 'CRITICAL' ? 'major' : i.severity === 'MAJOR' ? 'partial' : 'minor',
    startedAt: i.firstFailureAt,
    resolvedAt: i.resolvedAt,
  };
}

/** Status page management plus the public, unauthenticated view (display names and health only). */
export class StatusPageService {
  constructor(
    private readonly prisma: Db,
    private readonly redis: Redis,
    private readonly analytics: AnalyticsQueries,
    private readonly audit: AuditService,
    private readonly publicBaseUrl: string,
  ) {}

  async list(t: Tenant) {
    const pages = await this.prisma.statusPage.findMany({ where: { organizationId: t.orgId }, orderBy: { title: 'asc' } });
    const out = [];
    for (const p of pages) out.push(await this.toDto(this.prisma, t, p));
    return out;
  }

  async get(t: Tenant, id: string) {
    return this.toDto(this.prisma, t, await this.load(this.prisma, t, id));
  }

  async create(t: Tenant, req: PageRequest) {
    const dto = await this.prisma.$transaction(async (tx) => {
      if ((await tx.statusPage.count({ where: { slug: req.slug } })) > 0) throw ApiException.conflict('This status page URL is already taken');
      const p = await tx.statusPage.create({
        data: { id: randomUUID(), organizationId: t.orgId, title: req.title.trim(), slug: req.slug, description: req.description ?? null, ...(req.published != null ? { published: req.published } : {}) },
      });
      await this.replaceComponents(tx, t, p.id, req.components);
      await this.audit.record(t, 'STATUS_PAGE_CREATED', 'STATUS_PAGE', p.id, p.slug, tx);
      return this.toDto(tx, t, p);
    });
    return dto;
  }

  async update(t: Tenant, id: string, req: PageRequest) {
    let oldSlug = '';
    const dto = await this.prisma.$transaction(async (tx) => {
      const current = await this.load(tx, t, id);
      if (current.slug !== req.slug && (await tx.statusPage.count({ where: { slug: req.slug } })) > 0) {
        throw ApiException.conflict('This status page URL is already taken');
      }
      oldSlug = current.slug;
      const p = await tx.statusPage.update({
        where: { id },
        data: { title: req.title.trim(), slug: req.slug, description: req.description ?? null, ...(req.published != null ? { published: req.published } : {}), updatedAt: new Date() },
      });
      await this.replaceComponents(tx, t, p.id, req.components);
      await this.audit.record(t, 'STATUS_PAGE_UPDATED', 'STATUS_PAGE', p.id, p.slug, tx);
      return this.toDto(tx, t, p);
    });
    await this.evict(oldSlug);
    await this.evict(dto.slug);
    return dto;
  }

  async delete(t: Tenant, id: string) {
    const slug = await this.prisma.$transaction(async (tx) => {
      const p = await this.load(tx, t, id);
      await tx.statusPage.delete({ where: { id } });
      await this.audit.record(t, 'STATUS_PAGE_DELETED', 'STATUS_PAGE', id, p.slug, tx);
      return p.slug;
    });
    await this.evict(slug);
  }

  async announce(t: Tenant, pageId: string, req: AnnouncementRequest) {
    const { a, slug } = await this.prisma.$transaction(async (tx) => {
      const p = await this.load(tx, t, pageId);
      const startsAt = req.startsAt ?? new Date();
      if (req.endsAt != null && req.endsAt.getTime() <= startsAt.getTime()) throw ApiException.badRequest('endsAt must be after startsAt');
      const created = await tx.statusPageAnnouncement.create({
        data: {
          id: randomUUID(),
          statusPageId: p.id,
          organizationId: t.orgId,
          kind: req.kind,
          title: req.title.trim(),
          body: req.body.trim(),
          startsAt,
          endsAt: req.endsAt ?? null,
          createdAt: new Date(),
        },
      });
      await this.audit.record(t, 'STATUS_ANNOUNCEMENT_POSTED', 'STATUS_PAGE', p.id, `${req.kind}: ${created.title}`, tx);
      return { a: created, slug: p.slug };
    });
    await this.evict(slug);
    return toAnnouncement(a);
  }

  async deleteAnnouncement(t: Tenant, pageId: string, announcementId: string) {
    const slug = await this.prisma.$transaction(async (tx) => {
      const p = await this.load(tx, t, pageId);
      const a = await tx.statusPageAnnouncement.findFirst({ where: { id: announcementId, organizationId: t.orgId, statusPageId: p.id } });
      if (!a) throw ApiException.notFound('Announcement');
      await tx.statusPageAnnouncement.delete({ where: { id: a.id } });
      return p.slug;
    });
    await this.evict(slug);
  }

  /** Public, unauthenticated view. Contains only display names, health and incident summaries (cached 15s). */
  async publicStatus(slug: string) {
    try {
      const cached = await this.redis.get(cacheKey(slug));
      if (cached) return JSON.parse(cached) as unknown;
    } catch (e) {
      log.debug({ slug, err: (e as Error).message }, 'Public status cache miss');
    }
    const page = await this.prisma.statusPage.findFirst({ where: { slug, published: true } });
    if (!page) throw ApiException.notFound('Status page');
    const comps = await this.prisma.statusPageMonitor.findMany({ where: { statusPageId: page.id }, orderBy: { position: 'asc' } });
    const ids = comps.map((c) => c.monitorId);
    const monitors = new Map(
      (ids.length ? await this.prisma.monitor.findMany({ where: { id: { in: ids }, organizationId: page.organizationId } }) : []).map((m) => [m.id, m]),
    );
    const daily = await this.analytics.dailyUptime(ids, 90);
    const now = new Date();
    const components = [];
    const displayNames = new Map<string, string>();
    for (const c of comps) {
      const m = monitors.get(c.monitorId);
      if (!m) continue;
      displayNames.set(m.id, c.displayName);
      const status = (await isInMaintenance(this.prisma, m.organizationId, m.id, now))
        ? 'MAINTENANCE'
        : m.status === 'UP'
          ? 'OPERATIONAL'
          : m.status === 'DEGRADED'
            ? 'DEGRADED'
            : m.status === 'DOWN'
              ? 'OUTAGE'
              : 'UNKNOWN';
      const days = daily.get(m.id) ?? [];
      const total = days.reduce((s, d) => s + d.total, 0);
      const good = days.reduce((s, d) => s + d.successful + d.degraded, 0);
      components.push({ name: c.displayName, status, uptime90d: total === 0 ? null : good / total, days: days.map((d) => ({ date: d.t, uptime: d.uptime })) });
    }
    const overall = components.some((c) => c.status === 'OUTAGE')
      ? 'MAJOR_OUTAGE'
      : components.some((c) => c.status === 'DEGRADED')
        ? 'DEGRADED'
        : components.some((c) => c.status === 'MAINTENANCE')
          ? 'MAINTENANCE'
          : 'OPERATIONAL';
    const recent = ids.length
      ? await this.prisma.incident.findMany({
          where: {
            organizationId: page.organizationId,
            monitorId: { in: ids },
            OR: [{ resolvedAt: null }, { resolvedAt: { gte: new Date(now.getTime() - 14 * DAY_MS) } }],
          },
          orderBy: { firstDetectedAt: 'desc' },
        })
      : [];
    const anns = (await this.prisma.statusPageAnnouncement.findMany({ where: { statusPageId: page.id }, orderBy: { startsAt: 'desc' } }))
      .filter((a) => a.endsAt === null || a.endsAt.getTime() > now.getTime() - 7 * DAY_MS)
      .map(toAnnouncement);
    const result = {
      title: page.title,
      description: page.description,
      overallStatus: overall,
      components,
      activeIncidents: recent.filter((i) => isActive(i.status)).map((i) => toPublicIncident(i, displayNames)),
      pastIncidents: recent
        .filter((i) => !isActive(i.status))
        .slice(0, 20)
        .map((i) => toPublicIncident(i, displayNames)),
      announcements: anns,
      generatedAt: now,
    };
    try {
      await this.redis.set(cacheKey(slug), JSON.stringify(result, (_k, v: unknown) => (v === null ? undefined : v)), 'EX', CACHE_TTL_SECONDS);
    } catch (e) {
      log.debug({ err: (e as Error).message }, 'Could not cache public status');
    }
    return result;
  }

  private async replaceComponents(tx: Tx, t: Tenant, pageId: string, comps: PageRequest['components']) {
    await tx.statusPageMonitor.deleteMany({ where: { statusPageId: pageId } });
    if (comps == null) return;
    const ids = new Set(comps.map((c) => c.monitorId));
    if (ids.size !== comps.length) throw ApiException.badRequest('Each monitor may appear only once');
    if ((await tx.monitor.count({ where: { id: { in: [...ids] }, organizationId: t.orgId } })) !== ids.size) {
      throw ApiException.badRequest('Unknown monitor');
    }
    let position = 0;
    for (const c of comps) {
      await tx.statusPageMonitor.create({ data: { statusPageId: pageId, monitorId: c.monitorId, displayName: c.displayName.trim(), position: position++ } });
    }
  }

  private async evict(slug: string) {
    if (!slug) return;
    try {
      await this.redis.del(cacheKey(slug));
    } catch (e) {
      log.debug({ err: (e as Error).message }, 'Cache evict failed');
    }
  }

  private async load(db: Db | Tx, t: Tenant, id: string): Promise<StatusPage> {
    const p = await db.statusPage.findFirst({ where: { id, organizationId: t.orgId } });
    if (!p) throw ApiException.notFound('Status page');
    return p;
  }

  private async toDto(db: Db | Tx, t: Tenant, p: StatusPage) {
    const comps = await db.statusPageMonitor.findMany({ where: { statusPageId: p.id }, orderBy: { position: 'asc' } });
    const monitors = new Map(
      (comps.length
        ? await db.monitor.findMany({ where: { id: { in: comps.map((c) => c.monitorId) }, organizationId: t.orgId }, select: { id: true, name: true, status: true } })
        : []
      ).map((m) => [m.id, m]),
    );
    const anns = await db.statusPageAnnouncement.findMany({ where: { statusPageId: p.id }, orderBy: { startsAt: 'desc' } });
    return {
      id: p.id,
      slug: p.slug,
      title: p.title,
      description: p.description,
      published: p.published,
      publicUrl: `${this.publicBaseUrl}/status/${p.slug}`,
      components: comps.map((c) => {
        const m = monitors.get(c.monitorId);
        return { monitorId: c.monitorId, displayName: c.displayName, monitorName: m?.name ?? null, status: m?.status ?? null };
      }),
      announcements: anns.map(toAnnouncement),
      createdAt: p.createdAt,
    };
  }
}
