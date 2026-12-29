import type { Db, Tx } from '../config/prisma.js';
import { Prisma } from '../config/prisma.js';
import type { TimeRange } from '../common/timeRange.js';

export interface RangeDto {
  from: Date;
  to: Date;
  bucketSeconds: number;
  source: 'raw' | 'hourly_rollup';
}
export interface UptimePoint {
  t: Date;
  total: number;
  successful: number;
  degraded: number;
  failed: number;
  uptime: number | null;
}
export interface UptimeSummary {
  totalChecks: number;
  successful: number;
  degraded: number;
  failed: number;
  uptime: number | null;
  errorRate: number | null;
  downtimeSeconds: number;
}
export interface LatencyPoint {
  t: Date;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}
export interface LatencySummary {
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}
export interface CountPoint {
  t: Date;
  count: number;
}
export interface IncidentAnalytics {
  range: RangeDto;
  total: number;
  active: number;
  resolved: number;
  mttdSeconds: number | null;
  mttrSeconds: number | null;
  bySeverity: Record<string, number>;
  byRootCause: Record<string, number>;
  series: CountPoint[];
}
export interface RecoveryPoint {
  t: Date;
  succeeded: number;
  failed: number;
}
export interface MonitorPerformance {
  monitorId: string;
  name: string;
  status: string;
  totalChecks: number;
  uptime: number | null;
  avgLatency: number | null;
  p95Latency: number | null;
  incidents: number;
}

/** Converts pg aggregates (bigint, numeric/Decimal, double) to JS numbers. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  const n = Number(typeof v === 'object' ? String(v) : v);
  return Number.isFinite(n) ? n : null;
}
const n0 = (v: unknown) => num(v) ?? 0;
const int = (v: unknown) => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};

export function describeRange(r: TimeRange): RangeDto {
  return { from: r.from, to: r.to, bucketSeconds: r.bucketMs() / 1000, source: r.useRaw() ? 'raw' : 'hourly_rollup' };
}

const monitorFilter = (monitorId: string | null | undefined) =>
  monitorId ? Prisma.sql`AND monitor_id = ${monitorId}::uuid` : Prisma.empty;

/**
 * Aggregation queries. Everything is computed in PostgreSQL (date_bin bucketing, percentile_cont, FILTER) so the
 * application never loads raw check history into memory. Ranges up to 48h read raw scheduled checks; longer ranges
 * read the hourly rollup table. Uptime = (successful + degraded) / total scheduled checks.
 */
export class AnalyticsQueries {
  constructor(private readonly db: Db) {}

  async uptimeByMonitor(monitorIds: string[], since: Date): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (monitorIds.length === 0) return out;
    const rows = await this.db.$queryRaw<{ monitor_id: string; uptime: number }[]>`
      SELECT monitor_id::text AS monitor_id, count(*) FILTER (WHERE result <> 'FAILURE')::float8 / count(*) AS uptime
        FROM monitor_checks
       WHERE monitor_id = ANY(${monitorIds}::uuid[]) AND started_at >= ${since} AND check_kind = 'SCHEDULED'
       GROUP BY monitor_id`;
    for (const r of rows) out.set(r.monitor_id, n0(r.uptime));
    return out;
  }

  async uptimeSeries(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<UptimePoint[]> {
    const bucket = r.bucketInterval();
    const rows = r.useRaw()
      ? await this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT date_bin(${bucket}::interval, started_at, TIMESTAMPTZ '2000-01-01') AS t,
                 count(*) AS total,
                 count(*) FILTER (WHERE result = 'SUCCESS') AS ok,
                 count(*) FILTER (WHERE result = 'DEGRADED') AS deg,
                 count(*) FILTER (WHERE result = 'FAILURE') AS fail
            FROM monitor_checks
           WHERE organization_id = ${orgId}::uuid AND check_kind = 'SCHEDULED' ${monitorFilter(monitorId)}
             AND started_at >= ${r.from} AND started_at < ${r.to}
           GROUP BY 1 ORDER BY 1`
      : await this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT date_bin(${bucket}::interval, bucket_start, TIMESTAMPTZ '2000-01-01') AS t,
                 sum(total_checks) AS total, sum(successful_checks) AS ok, sum(degraded_checks) AS deg,
                 sum(failed_checks) AS fail
            FROM monitor_check_rollups
           WHERE organization_id = ${orgId}::uuid ${monitorFilter(monitorId)}
             AND bucket_start >= ${r.from} AND bucket_start < ${r.to}
           GROUP BY 1 ORDER BY 1`;
    return rows.map((row) => {
      const total = n0(row.total);
      const ok = n0(row.ok);
      const deg = n0(row.deg);
      return { t: row.t as Date, total, successful: ok, degraded: deg, failed: n0(row.fail), uptime: total === 0 ? null : (ok + deg) / total };
    });
  }

  async uptimeSummary(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<UptimeSummary> {
    let total = 0;
    let ok = 0;
    let deg = 0;
    let fail = 0;
    for (const p of await this.uptimeSeries(orgId, monitorId, r)) {
      total += p.total;
      ok += p.successful;
      deg += p.degraded;
      fail += p.failed;
    }
    const rows = await this.db.$queryRaw<{ downtime: unknown }[]>`
      SELECT COALESCE(sum(extract(epoch FROM LEAST(COALESCE(resolved_at, now()), ${r.to}::timestamptz)
                                            - GREATEST(first_failure_at, ${r.from}::timestamptz))), 0)::bigint AS downtime
        FROM incidents
       WHERE organization_id = ${orgId}::uuid AND kind = 'DOWN' ${monitorFilter(monitorId)}
         AND first_failure_at < ${r.to} AND COALESCE(resolved_at, now()) > ${r.from}`;
    return {
      totalChecks: total,
      successful: ok,
      degraded: deg,
      failed: fail,
      uptime: total === 0 ? null : (ok + deg) / total,
      errorRate: total === 0 ? null : fail / total,
      downtimeSeconds: n0(rows[0]?.downtime),
    };
  }

  async latencySeries(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<LatencyPoint[]> {
    const bucket = r.bucketInterval();
    const rows = r.useRaw()
      ? await this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT date_bin(${bucket}::interval, started_at, TIMESTAMPTZ '2000-01-01') AS t,
                 avg(response_time_ms) AS avg,
                 percentile_cont(0.50) WITHIN GROUP (ORDER BY response_time_ms) AS p50,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY response_time_ms) AS p95,
                 percentile_cont(0.99) WITHIN GROUP (ORDER BY response_time_ms) AS p99,
                 max(response_time_ms) AS max
            FROM monitor_checks
           WHERE organization_id = ${orgId}::uuid AND check_kind = 'SCHEDULED' AND response_time_ms IS NOT NULL
             ${monitorFilter(monitorId)} AND started_at >= ${r.from} AND started_at < ${r.to}
           GROUP BY 1 ORDER BY 1`
      : await this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT date_bin(${bucket}::interval, bucket_start, TIMESTAMPTZ '2000-01-01') AS t,
                 sum(avg_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS avg,
                 sum(p50_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS p50,
                 sum(p95_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS p95,
                 sum(p99_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS p99,
                 max(max_response_ms) AS max
            FROM monitor_check_rollups
           WHERE organization_id = ${orgId}::uuid AND avg_response_ms IS NOT NULL ${monitorFilter(monitorId)}
             AND bucket_start >= ${r.from} AND bucket_start < ${r.to}
           GROUP BY 1 ORDER BY 1`;
    return rows.map((row) => ({ t: row.t as Date, avg: num(row.avg), p50: num(row.p50), p95: num(row.p95), p99: num(row.p99), max: int(row.max) }));
  }

  async latencySummary(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<LatencySummary> {
    const rows = r.useRaw()
      ? await this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT avg(response_time_ms) AS avg,
                 percentile_cont(0.50) WITHIN GROUP (ORDER BY response_time_ms) AS p50,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY response_time_ms) AS p95,
                 percentile_cont(0.99) WITHIN GROUP (ORDER BY response_time_ms) AS p99,
                 max(response_time_ms) AS max
            FROM monitor_checks
           WHERE organization_id = ${orgId}::uuid AND check_kind = 'SCHEDULED' AND response_time_ms IS NOT NULL
             ${monitorFilter(monitorId)} AND started_at >= ${r.from} AND started_at < ${r.to}`
      : await this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT sum(avg_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS avg,
                 sum(p50_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS p50,
                 sum(p95_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS p95,
                 sum(p99_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS p99,
                 max(max_response_ms) AS max
            FROM monitor_check_rollups
           WHERE organization_id = ${orgId}::uuid AND avg_response_ms IS NOT NULL ${monitorFilter(monitorId)}
             AND bucket_start >= ${r.from} AND bucket_start < ${r.to}`;
    const row = rows[0] ?? {};
    return { avg: num(row.avg), p50: num(row.p50), p95: num(row.p95), p99: num(row.p99), max: int(row.max) };
  }

  async incidents(orgId: string, monitorId: string | null | undefined, r: TimeRange): Promise<IncidentAnalytics> {
    const where = Prisma.sql`WHERE organization_id = ${orgId}::uuid ${monitorFilter(monitorId)}
      AND first_detected_at >= ${r.from} AND first_detected_at < ${r.to}`;
    const [agg] = await this.db.$queryRaw<Record<string, unknown>[]>`
      SELECT count(*) AS total,
             count(*) FILTER (WHERE status IN ('OPEN','ACKNOWLEDGED','INVESTIGATING')) AS active,
             count(*) FILTER (WHERE status IN ('RESOLVED','CLOSED')) AS resolved,
             avg(extract(epoch FROM first_detected_at - first_failure_at)) AS mttd,
             avg(extract(epoch FROM resolved_at - first_failure_at)) FILTER (WHERE resolved_at IS NOT NULL) AS mttr
        FROM incidents ${where}`;
    const sev = await this.db.$queryRaw<{ k: string; c: unknown }[]>`SELECT severity AS k, count(*) c FROM incidents ${where} GROUP BY 1 ORDER BY 1`;
    const cause = await this.db.$queryRaw<{ k: string; c: unknown }[]>`
      SELECT COALESCE(root_cause_category, 'UNKNOWN') AS k, count(*) c FROM incidents ${where} GROUP BY 1 ORDER BY 2 DESC`;
    const series = await this.db.$queryRaw<{ t: Date; c: unknown }[]>`
      SELECT date_bin(${r.bucketInterval()}::interval, first_detected_at, TIMESTAMPTZ '2000-01-01') AS t, count(*) c
        FROM incidents ${where} GROUP BY 1 ORDER BY 1`;
    return {
      range: describeRange(r),
      total: n0(agg?.total),
      active: n0(agg?.active),
      resolved: n0(agg?.resolved),
      mttdSeconds: num(agg?.mttd),
      mttrSeconds: num(agg?.mttr),
      bySeverity: Object.fromEntries(sev.map((x) => [x.k, n0(x.c)])),
      byRootCause: Object.fromEntries(cause.map((x) => [x.k, n0(x.c)])),
      series: series.map((x) => ({ t: x.t, count: n0(x.c) })),
    };
  }

  async recoverySeries(orgId: string, r: TimeRange): Promise<RecoveryPoint[]> {
    const rows = await this.db.$queryRaw<{ t: Date; ok: unknown; fail: unknown }[]>`
      SELECT date_bin(${r.bucketInterval()}::interval, finished_at, TIMESTAMPTZ '2000-01-01') AS t,
             count(*) FILTER (WHERE status = 'SUCCEEDED') AS ok,
             count(*) FILTER (WHERE status IN ('FAILED','ESCALATED')) AS fail
        FROM recovery_executions
       WHERE organization_id = ${orgId}::uuid AND finished_at >= ${r.from} AND finished_at < ${r.to}
       GROUP BY 1 ORDER BY 1`;
    return rows.map((x) => ({ t: x.t, succeeded: n0(x.ok), failed: n0(x.fail) }));
  }

  async monitorPerformance(orgId: string, r: TimeRange): Promise<MonitorPerformance[]> {
    const checksAgg = r.useRaw()
      ? Prisma.sql`
          SELECT monitor_id, count(*) AS total,
                 count(*) FILTER (WHERE result <> 'FAILURE')::float8 / NULLIF(count(*), 0) AS uptime,
                 avg(response_time_ms) AS avg,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY response_time_ms) AS p95
            FROM monitor_checks
           WHERE organization_id = ${orgId}::uuid AND check_kind = 'SCHEDULED' AND started_at >= ${r.from} AND started_at < ${r.to}
           GROUP BY monitor_id`
      : Prisma.sql`
          SELECT monitor_id, sum(total_checks) AS total,
                 sum(successful_checks + degraded_checks)::float8 / NULLIF(sum(total_checks), 0) AS uptime,
                 sum(avg_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS avg,
                 sum(p95_response_ms * total_checks) / NULLIF(sum(total_checks), 0) AS p95
            FROM monitor_check_rollups
           WHERE organization_id = ${orgId}::uuid AND bucket_start >= ${r.from} AND bucket_start < ${r.to}
           GROUP BY monitor_id`;
    const rows = await this.db.$queryRaw<Record<string, unknown>[]>`
      WITH c AS (${checksAgg}),
           i AS (SELECT monitor_id, count(*) n FROM incidents WHERE organization_id = ${orgId}::uuid
                    AND first_detected_at >= ${r.from} AND first_detected_at < ${r.to} GROUP BY monitor_id)
      SELECT m.id::text AS id, m.name, m.status, COALESCE(c.total, 0) total, c.uptime, c.avg, c.p95, COALESCE(i.n, 0) incidents
        FROM monitors m LEFT JOIN c ON c.monitor_id = m.id LEFT JOIN i ON i.monitor_id = m.id
       WHERE m.organization_id = ${orgId}::uuid ORDER BY m.name`;
    return rows.map((x) => ({
      monitorId: x.id as string,
      name: x.name as string,
      status: x.status as string,
      totalChecks: n0(x.total),
      uptime: num(x.uptime),
      avgLatency: num(x.avg),
      p95Latency: num(x.p95),
      incidents: n0(x.incidents),
    }));
  }

  /** Recomputes hourly rollups for buckets touching [from, now). Idempotent upsert. */
  async refreshRollups(from: Date, db: Db | Tx = this.db): Promise<number> {
    return db.$executeRaw`
      INSERT INTO monitor_check_rollups (monitor_id, organization_id, bucket_start, total_checks, successful_checks,
             degraded_checks, failed_checks, avg_response_ms, p50_response_ms, p95_response_ms, p99_response_ms, max_response_ms)
      SELECT monitor_id, organization_id, date_trunc('hour', started_at) AS bucket,
             count(*), count(*) FILTER (WHERE result = 'SUCCESS'), count(*) FILTER (WHERE result = 'DEGRADED'),
             count(*) FILTER (WHERE result = 'FAILURE'), avg(response_time_ms),
             percentile_cont(0.50) WITHIN GROUP (ORDER BY response_time_ms),
             percentile_cont(0.95) WITHIN GROUP (ORDER BY response_time_ms),
             percentile_cont(0.99) WITHIN GROUP (ORDER BY response_time_ms),
             max(response_time_ms)
        FROM monitor_checks
       WHERE check_kind = 'SCHEDULED' AND started_at >= date_trunc('hour', ${from}::timestamptz)
       GROUP BY 1, 2, 3
      ON CONFLICT (monitor_id, bucket_start) DO UPDATE SET
             total_checks = EXCLUDED.total_checks, successful_checks = EXCLUDED.successful_checks,
             degraded_checks = EXCLUDED.degraded_checks, failed_checks = EXCLUDED.failed_checks,
             avg_response_ms = EXCLUDED.avg_response_ms, p50_response_ms = EXCLUDED.p50_response_ms,
             p95_response_ms = EXCLUDED.p95_response_ms, p99_response_ms = EXCLUDED.p99_response_ms,
             max_response_ms = EXCLUDED.max_response_ms`;
  }

  /** Daily uptime for the last N days for a set of monitors (status pages). */
  async dailyUptime(monitorIds: string[], days: number): Promise<Map<string, UptimePoint[]>> {
    const out = new Map<string, UptimePoint[]>();
    if (monitorIds.length === 0) return out;
    const rows = await this.db.$queryRaw<Record<string, unknown>[]>`
      SELECT monitor_id::text AS monitor_id, date_trunc('day', bucket_start) AS t, sum(total_checks) total,
             sum(successful_checks) ok, sum(degraded_checks) deg, sum(failed_checks) fail
        FROM monitor_check_rollups
       WHERE monitor_id = ANY(${monitorIds}::uuid[]) AND bucket_start >= date_trunc('day', now()) - make_interval(days => ${days - 1}::int)
       GROUP BY 1, 2 ORDER BY 2`;
    for (const x of rows) {
      const total = n0(x.total);
      const ok = n0(x.ok);
      const deg = n0(x.deg);
      const list = out.get(x.monitor_id as string) ?? [];
      list.push({ t: x.t as Date, total, successful: ok, degraded: deg, failed: n0(x.fail), uptime: total === 0 ? null : (ok + deg) / total });
      out.set(x.monitor_id as string, list);
    }
    return out;
  }
}
