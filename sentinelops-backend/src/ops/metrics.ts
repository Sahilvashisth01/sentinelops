import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Platform self-observability metrics (SentinelOps' own health, not customer API metrics).
 * Names follow the Prometheus rendering of the former Micrometer meters (`sentinel.checks.executed` ->
 * `sentinel_checks_executed_total`), so existing dashboards and alerts keep working.
 */
export class Metrics {
  readonly registry = new Registry();

  readonly httpRequests = new Histogram({
    name: 'http_server_requests_seconds',
    help: 'Inbound HTTP request latency',
    labelNames: ['method', 'uri', 'status', 'outcome'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  readonly checksExecuted = new Counter({
    name: 'sentinel_checks_executed_total',
    help: 'Health checks executed by this process',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  readonly checkDuration = new Histogram({
    name: 'sentinel_checks_duration_seconds',
    help: 'Health check wall-clock duration',
    labelNames: ['result'] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
    registers: [this.registry],
  });

  readonly jobsDispatched = new Counter({
    name: 'sentinel_jobs_dispatched_total',
    help: 'Monitoring jobs enqueued by the scheduler',
    registers: [this.registry],
  });

  readonly jobsRecovered = new Counter({
    name: 'sentinel_jobs_recovered_total',
    help: 'Jobs requeued from dead workers',
    registers: [this.registry],
  });

  readonly jobsStale = new Counter({
    name: 'sentinel_jobs_stale_total',
    help: 'Jobs skipped because their slot was too old',
    registers: [this.registry],
  });

  readonly bulkheadRejected = new Counter({
    name: 'sentinel_jobs_bulkhead_rejected_total',
    help: 'Jobs deferred because the per-host bulkhead was full',
    registers: [this.registry],
  });

  readonly jobsPending = new Gauge({
    name: 'sentinel_jobs_pending',
    help: 'Jobs waiting in the Redis queue',
    registers: [this.registry],
  });

  readonly realtimeSessions = new Gauge({
    name: 'sentinel_realtime_sessions',
    help: 'Connected STOMP sessions on this API node',
    registers: [this.registry],
  });

  readonly realtimeMessages = new Counter({
    name: 'sentinel_realtime_messages_total',
    help: 'Realtime events relayed by this API node, by outcome',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });

  readonly activeChecks = new Gauge({
    name: 'sentinel_worker_active_checks',
    help: 'Checks currently executing in this worker',
    registers: [this.registry],
  });

  readonly circuitBreakerState = new Gauge({
    name: 'sentinel_circuitbreaker_state',
    help: 'Circuit breaker state (0=CLOSED, 1=OPEN, 2=HALF_OPEN)',
    labelNames: ['name'] as const,
    registers: [this.registry],
  });

  readonly circuitBreakerTransitions = new Counter({
    name: 'sentinel_circuitbreaker_transitions_total',
    help: 'Circuit breaker state transitions',
    labelNames: ['name', 'to'] as const,
    registers: [this.registry],
  });

  readonly errors = new Counter({
    name: 'sentinel_errors_total',
    help: 'Unhandled errors by component',
    labelNames: ['component'] as const,
    registers: [this.registry],
  });

  /**
   * PostgreSQL pool usage and the alert/recovery backlogs, read when Prometheus scrapes (Phase 9 observability).
   * Backlog queries use the partial "due" indexes; if the database is down the last values stay and the error
   * shows up in the health endpoint instead.
   */
  observeDatabase(pool: { totalCount: number; idleCount: number; waitingCount: number }, db: { $queryRaw: <T>(q: TemplateStringsArray, ...v: unknown[]) => Promise<T> }) {
    new Gauge({
      name: 'sentinel_db_pool_connections',
      help: 'PostgreSQL pool connections by state (waiting = requests queued for a connection)',
      labelNames: ['state'] as const,
      registers: [this.registry],
      collect() {
        this.set({ state: 'total' }, pool.totalCount);
        this.set({ state: 'idle' }, pool.idleCount);
        this.set({ state: 'waiting' }, pool.waitingCount);
      },
    });
    new Gauge({
      name: 'sentinel_backlog_due',
      help: 'Work that is due now: alert deliveries (alerts) and recovery steps (recovery)',
      labelNames: ['queue'] as const,
      registers: [this.registry],
      async collect() {
        try {
          const rows = await db.$queryRaw<{ alerts: bigint; recovery: bigint }[]>`
            SELECT (SELECT count(*) FROM notification_events WHERE status IN ('PENDING','FAILED','SENDING') AND next_attempt_at IS NOT NULL AND next_attempt_at <= now() AND attempts < max_attempts) AS alerts,
                   (SELECT count(*) FROM recovery_executions WHERE status = 'SCHEDULED' AND next_run_at <= now()) AS recovery`;
          this.set({ queue: 'alerts' }, Number(rows[0]?.alerts ?? 0));
          this.set({ queue: 'recovery' }, Number(rows[0]?.recovery ?? 0));
        } catch {
          /* database unavailable: keep the last values */
        }
      },
    });
  }

  constructor(role: string) {
    this.registry.setDefaultLabels({ application: 'sentinelops', role });
    collectDefaultMetrics({ register: this.registry });
  }
}
