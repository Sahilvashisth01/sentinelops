import type { Db } from '../config/prisma.js';
import { ApiException } from '../common/errors.js';
import { TimeRange } from '../common/timeRange.js';
import type { IncidentService } from '../incident/incidentService.js';
import { toCheckDto } from '../monitor/monitorService.js';
import type { RecoveryService } from '../recovery/recoveryService.js';
import type { Tenant } from '../security/principal.js';
import { describeRange, type AnalyticsQueries } from './queries.js';

const DAY_MS = 86_400_000;

interface RangeQuery {
  range?: string;
  from?: Date;
  to?: Date;
}

export class AnalyticsService {
  constructor(
    private readonly prisma: Db,
    private readonly queries: AnalyticsQueries,
    private readonly incidents: IncidentService,
    private readonly recovery: RecoveryService,
  ) {}

  private async checkMonitor(t: Tenant, monitorId: string | undefined) {
    if (monitorId && (await this.prisma.monitor.count({ where: { id: monitorId, organizationId: t.orgId } })) === 0) {
      throw ApiException.notFound('Monitor');
    }
  }

  async overview(t: Tenant) {
    const counts = await this.prisma.monitor.groupBy({ by: ['status'], where: { organizationId: t.orgId }, _count: { _all: true } });
    const c = (s: string) => counts.find((x) => x.status === s)?._count._all ?? 0;
    const total = counts.reduce((sum, x) => sum + x._count._all, 0);
    const day = TimeRange.resolve('24h');
    const [uptime, latency, recent, recentChecks, openIncidents, recovery] = await Promise.all([
      this.queries.uptimeSummary(t.orgId, null, day),
      this.queries.latencySummary(t.orgId, null, day),
      this.incidents.search(t, { state: 'all' }, 0, 6, 'firstDetectedAt,desc'),
      this.prisma.monitorCheck.findMany({ where: { organizationId: t.orgId }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: 12 }),
      this.prisma.incident.count({ where: { organizationId: t.orgId, status: { in: ['OPEN', 'ACKNOWLEDGED', 'INVESTIGATING'] } } }),
      this.recovery.stats(t, new Date(Date.now() - 30 * DAY_MS)),
    ]);
    const monitorIds = [...new Set(recentChecks.map((x) => x.monitorId))];
    const names = monitorIds.length ? await this.prisma.monitor.findMany({ where: { id: { in: monitorIds } }, select: { id: true, name: true } }) : [];
    return {
      totalMonitors: total,
      up: c('UP'),
      degraded: c('DEGRADED'),
      down: c('DOWN'),
      paused: c('PAUSED'),
      pending: c('PENDING'),
      openIncidents,
      uptime24h: uptime.uptime,
      avgLatency24h: latency.avg,
      failedChecks24h: uptime.failed,
      totalChecks24h: uptime.totalChecks,
      recovery,
      recentIncidents: recent.content,
      recentChecks: recentChecks.map(toCheckDto),
      monitorNames: Object.fromEntries(names.map((m) => [m.id, m.name])),
    };
  }

  async uptime(t: Tenant, q: RangeQuery, monitorId?: string) {
    await this.checkMonitor(t, monitorId);
    const r = TimeRange.resolve(q.range ?? '24h', q.from, q.to);
    const [summary, series] = await Promise.all([this.queries.uptimeSummary(t.orgId, monitorId, r), this.queries.uptimeSeries(t.orgId, monitorId, r)]);
    return { range: describeRange(r), summary, series };
  }

  async latency(t: Tenant, q: RangeQuery, monitorId?: string) {
    await this.checkMonitor(t, monitorId);
    const r = TimeRange.resolve(q.range ?? '24h', q.from, q.to);
    const [summary, series] = await Promise.all([this.queries.latencySummary(t.orgId, monitorId, r), this.queries.latencySeries(t.orgId, monitorId, r)]);
    return { range: describeRange(r), summary, series };
  }

  async incidentStats(t: Tenant, q: RangeQuery, monitorId?: string) {
    await this.checkMonitor(t, monitorId);
    return this.queries.incidents(t.orgId, monitorId, TimeRange.resolve(q.range ?? '7d', q.from, q.to));
  }

  async recoveryStats(t: Tenant, q: RangeQuery) {
    const r = TimeRange.resolve(q.range ?? '7d', q.from, q.to);
    const [stats, series] = await Promise.all([this.recovery.stats(t, r.from), this.queries.recoverySeries(t.orgId, r)]);
    return { range: describeRange(r), stats, series };
  }

  async monitors(t: Tenant, q: RangeQuery) {
    return this.queries.monitorPerformance(t.orgId, TimeRange.resolve(q.range ?? '24h', q.from, q.to));
  }
}
