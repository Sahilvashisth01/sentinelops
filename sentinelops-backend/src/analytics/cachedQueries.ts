import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import type { Db } from '../config/prisma.js';
import { getLogger } from '../config/logger.js';
import type { TimeRange } from '../common/timeRange.js';
import { AnalyticsQueries, type LatencyPoint, type LatencySummary, type UptimePoint, type UptimeSummary } from './queries.js';

const log = getLogger('analytics');

/**
 * Short-lived Redis cache for the check-history aggregates (uptime and latency summaries and series, list-page
 * uptime). Phase 9 load tests showed these raw-check aggregations were about 90% of PostgreSQL time: every
 * dashboard re-aggregated the same 24 hours of checks on each refresh. Only named ranges ending "now" are cached
 * (custom ranges are not), keyed per organization, monitor and range, for a few seconds: new checks arrive at
 * most every check interval, so a 24-hour statistic a few seconds old is indistinguishable. Incident counts and
 * statuses are never cached. PostgreSQL stays the source of truth; any Redis error falls back to the query.
 */
export class CachedAnalyticsQueries extends AnalyticsQueries {
  constructor(
    db: Db,
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
  ) {
    super(db);
  }

  private async cached<T>(key: string | null, load: () => Promise<T>, revive?: (v: T) => T): Promise<T> {
    if (key === null) return load();
    const full = `sentinel:cache:analytics:${key}`;
    try {
      const hit = await this.redis.get(full);
      if (hit !== null) {
        const v = JSON.parse(hit) as T;
        return revive ? revive(v) : v;
      }
    } catch (e) {
      log.debug({ err: (e as Error).message }, 'Analytics cache read failed');
    }
    const value = await load();
    try {
      await this.redis.set(full, JSON.stringify(value), 'EX', this.ttlSeconds);
    } catch (e) {
      log.debug({ err: (e as Error).message }, 'Analytics cache write failed');
    }
    return value;
  }

  private key(kind: string, orgId: string, monitorId: string | null | undefined, r: TimeRange): string | null {
    return r.label ? `${orgId}:${kind}:${monitorId ?? 'all'}:${r.label}` : null;
  }

  override uptimeSummary(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<UptimeSummary> {
    return this.cached(this.key('uptime-summary', orgId, monitorId, r), () => super.uptimeSummary(orgId, monitorId, r));
  }

  override uptimeSeries(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<UptimePoint[]> {
    return this.cached(this.key('uptime-series', orgId, monitorId, r), () => super.uptimeSeries(orgId, monitorId, r), revivePoints);
  }

  override latencySummary(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<LatencySummary> {
    return this.cached(this.key('latency-summary', orgId, monitorId, r), () => super.latencySummary(orgId, monitorId, r));
  }

  override latencySeries(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<LatencyPoint[]> {
    return this.cached(this.key('latency-series', orgId, monitorId, r), () => super.latencySeries(orgId, monitorId, r), revivePoints);
  }

  /** 24-hour uptime column of the monitors list, cached per page of monitor ids. */
  override async uptimeByMonitor(monitorIds: string[], since: Date): Promise<Map<string, number>> {
    if (monitorIds.length === 0) return new Map();
    const ids = [...monitorIds].sort().join(',');
    const key = `list-uptime:${createHash('sha256').update(ids).digest('hex').slice(0, 32)}:${Math.round((Date.now() - since.getTime()) / 60_000)}m`;
    const entries = await this.cached(key, async () => [...(await super.uptimeByMonitor(monitorIds, since)).entries()]);
    return new Map(entries);
  }
}

function revivePoints<T extends { t: Date }>(points: T[]): T[] {
  for (const p of points) p.t = new Date(p.t as unknown as string);
  return points;
}
