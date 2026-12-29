import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';

/**
 * Direct-SQL fixtures for rows that, in production, only the monitoring/detection/recovery engines create
 * (those engines arrive in Phases 5–6). They let the REST layer be tested against realistic data now.
 */
export class Seeder {
  private n = 1000;
  constructor(private readonly db: PrismaClient) {}

  async checks(orgId: string, monitorId: string, rows: { at: Date; result: 'SUCCESS' | 'DEGRADED' | 'FAILURE'; ms?: number | null; status?: number | null; failureType?: string | null }[]) {
    for (const r of rows) {
      await this.db.$executeRawUnsafe(
        `INSERT INTO monitor_checks (execution_id, monitor_id, organization_id, started_at, completed_at, duration_ms, response_time_ms,
           http_status, failure_type, worker_id, region, result) VALUES ($1,$2::uuid,$3::uuid,$4,$4,$5,$6,$7,$8,'seed','default',$9)`,
        `seed-${randomUUID()}`, monitorId, orgId, r.at, r.ms ?? 0, r.ms ?? null, r.status ?? null, r.failureType ?? null, r.result,
      );
    }
  }

  async incident(orgId: string, monitorId: string, o: { status?: string; severity?: string; detectedAt?: Date; resolvedAt?: Date | null; title?: string } = {}) {
    const id = randomUUID();
    const at = o.detectedAt ?? new Date(Date.now() - 10 * 60_000);
    this.n += 1;
    await this.db.$executeRawUnsafe(
      `INSERT INTO incidents (id, organization_id, monitor_id, number, title, severity, status, failure_type, first_failure_at,
         first_detected_at, last_detected_at, resolved_at, failed_checks)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,'HTTP_5XX',$8,$8,$8,$9,3)`,
      id, orgId, monitorId, this.n, o.title ?? 'Payments API is down', o.severity ?? 'CRITICAL', o.status ?? 'OPEN', at, o.resolvedAt ?? null,
    );
    return id;
  }

  async execution(orgId: string, incidentId: string, monitorId: string, policyId: string | null, status = 'PENDING_APPROVAL') {
    const id = randomUUID();
    await this.db.$executeRawUnsafe(
      `INSERT INTO recovery_executions (id, organization_id, incident_id, monitor_id, policy_id, status, max_attempts)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,3)`,
      id, orgId, incidentId, monitorId, policyId, status,
    );
    return id;
  }

  async delivery(orgId: string, channelId: string, status = 'FAILED') {
    const id = randomUUID();
    await this.db.$executeRawUnsafe(
      `INSERT INTO notification_events (id, organization_id, channel_id, event_type, dedup_key, subject, body, status, attempts, last_error)
       VALUES ($1::uuid,$2::uuid,$3::uuid,'INCIDENT_OPENED',$4,'Incident','Body',$5,5,'HTTP 500')`,
      id, orgId, channelId, `seed-${id}`, status,
    );
    return id;
  }

  async inbox(orgId: string, userId: string, title = 'Incident opened') {
    const id = randomUUID();
    await this.db.$executeRawUnsafe(
      `INSERT INTO in_app_notifications (id, organization_id, user_id, title, body, severity) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'b','CRITICAL')`,
      id, orgId, userId, title,
    );
    return id;
  }
}
