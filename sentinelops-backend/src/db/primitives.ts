import type { Db } from '../config/prisma.js';
import type { CheckKind, CheckResult, FailureType } from './enums.js';

/** Either the root client or an interactive-transaction client. */
export type DbClient = Pick<Db, '$queryRaw' | '$executeRaw'>;

/**
 * Low-level SQL that Prisma's query API cannot express (row locks, SKIP LOCKED, ON CONFLICT, RETURNING on
 * UPDATE ... FROM). Statements are byte-for-byte equivalent to the former Spring Data native queries and are
 * always parameterised through Prisma's tagged templates.
 */

export interface ClaimedJob {
  monitorId: string;
  /** Scheduled slot (epoch seconds of the claimed next_check_at). */
  slot: number;
}

/**
 * Claims due monitors for dispatch. FOR UPDATE SKIP LOCKED lets several schedulers run concurrently without
 * double-claiming; advancing next_check_at in the same statement makes the claim durable. Must run inside a
 * transaction (a single statement is its own transaction when called on the root client).
 */
export async function claimDueMonitors(db: DbClient, now: Date, limit: number): Promise<ClaimedJob[]> {
  const rows = await db.$queryRaw<{ job: string }[]>`
    WITH due AS (
        SELECT id, next_check_at FROM monitors
        WHERE active = TRUE AND next_check_at <= CAST(${now} AS timestamptz)
        ORDER BY next_check_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
    )
    UPDATE monitors m
       SET next_check_at = GREATEST(due.next_check_at + make_interval(secs => m.check_interval_seconds),
                                    CAST(${now} AS timestamptz) + make_interval(secs => m.check_interval_seconds) - interval '1 second')
      FROM due
     WHERE m.id = due.id
    RETURNING m.id || '|' || floor(extract(epoch from due.next_check_at))::bigint AS job`;
  return rows.map((r) => parseJob(r.job));
}

/** Job wire format shared with the Redis queue: "<monitorId>|<slotEpochSeconds>". */
export function formatJob(job: ClaimedJob): string {
  return `${job.monitorId}|${job.slot}`;
}

export function parseJob(raw: string): ClaimedJob {
  const idx = raw.lastIndexOf('|');
  const slot = Number(raw.slice(idx + 1));
  if (idx <= 0 || !Number.isSafeInteger(slot)) throw new Error(`Malformed job: ${raw}`);
  return { monitorId: raw.slice(0, idx), slot };
}

/** Deterministic execution id of a scheduled slot - the idempotency key of monitor_checks. */
export function executionIdFor(job: ClaimedJob): string {
  return `${job.monitorId}:${job.slot}`;
}

export interface CheckRow {
  executionId: string;
  monitorId: string;
  organizationId: string;
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  responseTimeMs: number | null;
  httpStatus: number | null;
  responseSize: number | null;
  result: CheckResult;
  failureType: FailureType | null;
  errorMessage: string | null;
  workerId: string;
  region: string;
  retryCount: number;
  checkKind: CheckKind;
}

/**
 * Idempotent check persistence: a redelivered job (at-least-once queue) inserts nothing the second time.
 * Returns true when this call inserted the row.
 */
export async function insertCheckIfAbsent(db: DbClient, c: CheckRow): Promise<boolean> {
  const n = await db.$executeRaw`
    INSERT INTO monitor_checks (execution_id, monitor_id, organization_id, started_at, completed_at, duration_ms,
                                response_time_ms, http_status, response_size, result, failure_type, error_message,
                                worker_id, region, retry_count, check_kind)
    VALUES (${c.executionId}, CAST(${c.monitorId} AS uuid), CAST(${c.organizationId} AS uuid), ${c.startedAt}, ${c.completedAt},
            ${c.durationMs}, ${c.responseTimeMs}, ${c.httpStatus}, ${c.responseSize}, ${c.result}, ${c.failureType},
            ${c.errorMessage}, ${c.workerId}, ${c.region}, ${c.retryCount}, ${c.checkKind})
    ON CONFLICT (execution_id) DO NOTHING`;
  return n === 1;
}

/** Allocates the next per-organization incident number atomically (row-level lock on the organization). */
export async function nextIncidentNumber(db: DbClient, organizationId: string): Promise<bigint> {
  const rows = await db.$queryRaw<{ incident_seq: bigint }[]>`
    UPDATE organizations SET incident_seq = incident_seq + 1 WHERE id = CAST(${organizationId} AS uuid) RETURNING incident_seq`;
  if (!rows[0]) throw new Error(`Organization ${organizationId} not found`);
  return BigInt(rows[0].incident_seq);
}

/**
 * Locks a monitor row for the rest of the transaction (serialises detection for one monitor across workers).
 * Returns false if the monitor no longer exists.
 */
export async function lockMonitor(db: DbClient, monitorId: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`SELECT id FROM monitors WHERE id = CAST(${monitorId} AS uuid) FOR UPDATE`;
  return rows.length === 1;
}
