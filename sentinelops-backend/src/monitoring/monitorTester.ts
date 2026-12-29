import type { AuditService } from '../audit/auditService.js';
import type { Db } from '../config/prisma.js';
import { insertCheckIfAbsent } from '../db/primitives.js';
import type { MonitorRequest, MonitorService } from '../monitor/monitorService.js';
import type { Tenant } from '../security/principal.js';
import { randomUUID } from 'node:crypto';
import type { CheckRunner, CheckTarget, ExecutedCheck } from './checkRunner.js';
import { toCheckRow } from './detectionEngine.js';
import { sanitize } from './failure.js';

/** Response of the two "test" endpoints (Java MonitorDtos.TestResult). */
export interface TestResult {
  result: string;
  failureType: string | null;
  message: string | null;
  httpStatus: number | null;
  responseTimeMs: number | null;
  responseSize: number | null;
  checkedAt: Date;
}

export function toTestResult(e: ExecutedCheck): TestResult {
  const o = e.outcome;
  return {
    result: o.result,
    failureType: o.failureType,
    message: sanitize(o.message),
    httpStatus: o.httpStatus,
    responseTimeMs: o.responseTimeMs,
    responseSize: o.responseSize,
    checkedAt: e.completedAt,
  };
}

/** On-demand checks from the UI (Java MonitorService.test / testDraft). They never change monitor health state. */
export class MonitorTester {
  constructor(
    private readonly prisma: Db,
    private readonly monitors: MonitorService,
    private readonly runner: CheckRunner,
    private readonly audit: AuditService,
    private readonly workerId: string,
  ) {}

  /** Runs a real check of a saved monitor, records it as a MANUAL check and audits it. */
  async test(t: Tenant, id: string): Promise<TestResult> {
    const m = await this.monitors.load(this.prisma, t, id);
    const executed = await this.runner.run(m);
    await insertCheckIfAbsent(this.prisma, toCheckRow(m, executed, `manual-${randomUUID()}`, this.workerId, 'MANUAL'));
    await this.audit.record(t, 'MONITOR_TESTED', 'MONITOR', id, executed.outcome.result);
    return toTestResult(executed);
  }

  /**
   * Tests an unsaved configuration from the create/edit form. Nothing is persisted. With `existingId`, the stored
   * (write-only) header and credential secrets of that monitor fill in values the form left blank.
   */
  async testDraft(t: Tenant, req: MonitorRequest, existingId: string | undefined): Promise<TestResult> {
    const existing = existingId !== undefined ? await this.monitors.load(this.prisma, t, existingId) : null;
    const cfg = await this.monitors.apply(this.prisma, t, existing, req, existing === null);
    const target: CheckTarget = { ...cfg };
    return toTestResult(await this.runner.run(target));
  }
}
