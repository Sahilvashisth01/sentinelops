# SentinelOps architecture

SentinelOps is a **modular monolith**: one Node.js + TypeScript (Express) codebase and one Docker image, started in different **roles**
(`SENTINELOPS_ROLE`). PostgreSQL is the source of truth; Redis is used only for coordination, queues, caching,
rate limiting and event fan-out. There is no Kafka and there are no microservices: the moving parts are a stateless
API tier and a horizontally scalable worker tier that share the same code.

| Role | Runs | Scale |
|---|---|---|
| `api` | REST API, WebSocket/STOMP, scheduler (dispatch + reaper), notification dispatcher, rollups and retention | 1..n (scheduler uses a Redis lock + `SKIP LOCKED`, so extra instances are safe) |
| `worker` | Health-check workers, recovery runner | 1..n (`docker compose up --scale worker=N`) |
| `all` | Everything in one process (local development and integration tests) | 1 |

## System diagram

```mermaid
flowchart TB
    user([User / browser]) --> nginx[Nginx<br/>SPA + reverse proxy]
    status([Public visitor]) --> nginx
    nginx -->|/api, /ws| api

    subgraph API["Node.js - api role"]
        api[REST controllers<br/>JWT + tenant + RBAC]
        ws[STOMP /ws<br/>org-scoped topics]
        sched[Monitor scheduler<br/>claim due monitors]
        reaper[Job reaper]
        notif[Notification dispatcher<br/>outbox + circuit breakers]
        rollup[Rollups + retention]
    end

    subgraph WORKER["Node.js - worker role (xN)"]
        wk[Monitoring workers<br/>bounded pool + per-host bulkheads]
        rec[Recovery runner<br/>allowlisted actions]
        http[SafeHttpClient<br/>SSRF-validating resolver]
    end

    pg[(PostgreSQL<br/>source of truth)]
    rd[(Redis<br/>queue, locks, rate limits,<br/>cache, pub/sub)]
    targets([Monitored APIs])
    hooks([Recovery webhooks])
    channels([Email / Slack / webhooks])

    api --> pg
    api --> rd
    sched -->|SELECT ... FOR UPDATE SKIP LOCKED| pg
    sched -->|LPUSH job, SET NX dedup| rd
    wk -->|BLMOVE pending → processing:worker| rd
    wk --> http --> targets
    wk -->|check + detection (row lock)| pg
    rec --> http --> hooks
    rec --> pg
    notif --> pg
    notif --> channels
    pg -. after-commit events .-> rd
    rd -. pub/sub .-> ws
    ws --> user
    reaper --> rd
```

## Check lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant S as Scheduler (api)
    participant PG as PostgreSQL
    participant R as Redis
    participant W as Worker
    participant T as Target API
    participant D as Detection engine
    participant I as Incidents / Recovery / Alerts

    S->>PG: claimDue(now) - FOR UPDATE SKIP LOCKED, advance next_check_at
    S->>R: SET NX dedup:{monitorId|slot}; LPUSH pending
    W->>R: BLMOVE pending → processing:{workerId}
    W->>R: SET NX inflight:{monitorId} (skip if already executing)
    W->>T: HTTP GET/HEAD (SSRF-checked at connect, timeouts, size cap, retries for GET/HEAD only)
    W->>D: recordScheduledCheck(executionId = monitorId:slot)
    D->>PG: INSERT check ON CONFLICT (execution_id) DO NOTHING
    D->>PG: SELECT monitor FOR UPDATE, update counters/state
    D->>I: transition DOWN/DEGRADED/UP → open/resolve incident, schedule recovery, enqueue alerts
    W->>R: LREM processing:{workerId} (ack)
```

## Consistency guarantees and trade-offs

**Delivery is at-least-once; effects are idempotent.**

* The scheduler claims due monitors inside a transaction with `FOR UPDATE SKIP LOCKED` and advances
  `next_check_at` in the same statement, so two scheduler instances never claim the same slot. A Redis lock
  (`SET NX PX`, compare-and-delete release) additionally keeps ticks from overlapping.
* Every job is `monitorId|scheduledEpochSecond`. It is enqueued only if `SET NX sentinel:jobs:dedup:<job>` succeeds.
* Workers move jobs atomically from `pending` to their own `processing:<worker>` list (`BLMOVE`) and remove them
  only after the result is committed. Each worker refreshes a heartbeat key; the reaper returns jobs of workers
  whose heartbeat expired to `pending`. **A crashed worker's jobs are therefore re-executed**, possibly after the
  original request already reached the target.
* The check result is keyed by `execution_id = monitorId:slot` with a unique constraint and
  `INSERT ... ON CONFLICT DO NOTHING`. A re-executed slot is recorded once and its state transition is applied once
  (`recordScheduledCheck` returns `false` for duplicates and skips detection).
* Redis locks are an **optimization, not a correctness guarantee**: if a lock expires during a GC pause, two workers
  may probe the same monitor. The unique execution id and the row lock on the monitor during detection keep the
  persisted state correct. Health checks are GET/HEAD (or explicitly declared-safe POST, never retried), so
  duplicate probes are harmless.
* Jobs older than `2 × interval + 60 s` are dropped as stale instead of producing a burst of late checks after an outage.
* Incident creation is serialized by the monitor row lock **and** a partial unique index
  (`one active incident per monitor`), so concurrent failures can never create duplicate incidents. Recovery
  executions have the same protection (`one active execution per incident`).
* Notifications use a transactional outbox (`notification_events`) with a unique `dedup_key`; the dispatcher claims
  rows with `SKIP LOCKED` and a lease, retries with exponential backoff and full jitter, and records every attempt.
  A send that succeeded but whose acknowledgement was lost can be delivered twice (at-least-once); webhooks carry an
  `X-SentinelOps-Event` and idempotency-friendly ids so receivers can deduplicate.
* Real-time events are published to Redis pub/sub **after commit** and are best effort; the UI also polls
  (15 s when the socket is down, slower when live), so a missed event only delays a refresh.

## Failure detection rules

| From | Condition | To | Side effects |
|---|---|---|---|
| UP / PENDING | `failureThreshold` consecutive failures | DOWN | Open DOWN incident (unless in maintenance), schedule recovery, alert |
| UP / PENDING | `degradedThreshold` consecutive slow (but valid) responses | DEGRADED | Open WARNING incident |
| DEGRADED | `failureThreshold` consecutive failures | DOWN | Existing incident escalated to DOWN |
| DOWN | `recoveryThreshold` consecutive successes | UP | Resolve incident, recovery notification |
| DOWN | recovery verification passes N checks | UP | Resolve incident with outcome `RECOVERED` |
| any | ≥ `flapping-transitions` state changes within the last `flapping-window` checks | flag `flapping` | "Incident opened" alerts are suppressed (recorded as SUPPRESSED) while flapping |

Failures are classified as `HTTP_5XX`, `UNEXPECTED_STATUS`, `CONNECTION_REFUSED`, `CONNECTION_TIMEOUT`,
`CONNECTION_RESET`, `DNS_FAILURE`, `TLS_ERROR`, `TIMEOUT`, `RESPONSE_VALIDATION`, `UNEXPECTED_BODY`,
`MALFORMED_RESPONSE`, `HIGH_LATENCY`, `RESPONSE_TOO_LARGE`, `BLOCKED_TARGET`, each with a root-cause category
(network, DNS, TLS, application, contract, performance, policy). Severity: network/DNS/TLS/timeouts → CRITICAL,
5xx/unexpected status/malformed → MAJOR, validation/latency → WARNING; escalation after failed recovery → CRITICAL.

## Recovery engine

Recovery is **opt-in per monitor** via a policy created by an ADMIN. Only three allowlisted action types exist,
executed in order:

1. `RETRY_HEALTH_CHECK` - re-probe the target (if healthy, the webhook is skipped).
2. `WEBHOOK` - POST a signed JSON payload (`X-SentinelOps-Signature: sha256=HMAC`, `Idempotency-Key`) to the
   organization's own endpoint, SSRF-validated, with the policy's action timeout and a circuit breaker.
   Non-idempotent webhooks are called **at most once per incident**.
3. `NOTIFY_TEAM` - recovery-in-progress notification.

Then a **VERIFY** phase runs `verificationChecks` probes (recorded as `VERIFICATION` checks, separate from scheduled
checks and from in-check transport retries). On failure the next attempt is scheduled with exponential backoff and
±20 % jitter up to `maxAttempts`; afterwards the incident is escalated (severity CRITICAL + escalation alert) or the
execution is marked FAILED. Cooldown prevents back-to-back executions per monitor; `requiresApproval` parks the
execution in `PENDING_APPROVAL` until an ADMIN approves or rejects it. There is no way to submit commands or scripts.

## Analytics definitions

* **Uptime** = (successful + degraded scheduled checks) / total scheduled checks in the range. Manual and
  verification checks are excluded. Degraded counts as available (slow but correct).
* **Error rate** = failed scheduled checks / total scheduled checks.
* **Downtime** = total duration of `DOWN` incidents overlapping the range (open incidents count until now).
* **MTTD** = mean(`first_detected_at - first_failure_at`) - time from the first failing check to incident creation.
* **MTTR** = mean(`resolved_at - first_failure_at`) over resolved incidents.
* **Percentiles** are computed in SQL with `percentile_cont` over raw checks for ranges ≤ 48 h. Longer ranges read
  `monitor_check_rollups` (hourly, upserted every minute for the last 2 h), where p95/p99 are count-weighted
  averages of hourly percentiles - an approximation, documented in the UI.
* **Retention**: raw checks are deleted after the organization's `check_retention_days` (default 30) in batches;
  rollups and incident history are kept.

## Security

* **SSRF**: `SsrfGuard.validateUrl` (http/https only, no userinfo, port allowlist, blocked infrastructure names and
  internal suffixes, single-label hosts, IP literal and obfuscated-IPv4 checks) runs on save and before every
  request and redirect hop. `SafeAddressResolverGroup` validates the **resolved addresses the client actually
  connects to** (private, loopback, link-local/metadata, CGNAT, ULA, mapped/6to4/NAT64-embedded, multicast,
  reserved), which defeats DNS rebinding. Proxies are disabled, redirects are off by default and validated per hop,
  bodies are capped (`MAX_RESPONSE_BYTES`), and connect/read/total timeouts are enforced. The only escape hatch is
  the operator-controlled exact-name allowlist `SSRF_ALLOWED_HOSTS`.
* **Auth**: BCrypt (cost 12) with constant-time dummy hash for unknown users; 15-min HS256 access tokens kept in
  memory by the SPA; rotating refresh tokens (hashed in the DB, HttpOnly `SameSite=Strict` cookie scoped to
  `/api/auth`) with reuse detection revoking the whole token family; API keys stored as SHA-256 hashes.
* **Tenant isolation**: every organization-owned query filters by `organization_id` taken from the verified
  membership (`TenantResolver`), never from the request body; other tenants' ids return 404. STOMP subscriptions
  are authorized per organization topic.
* **Secrets**: monitor credentials/headers, webhook URLs and signing secrets are AES-256-GCM encrypted at rest,
  write-only in the API (masked hints only), and scrubbed from error messages.
* **Other**: Bean Validation on every DTO, JPA parameter binding only, CSP and security headers, CORS allowlist,
  stateless API (CSRF not applicable to bearer tokens; the refresh cookie is SameSite=Strict and path-scoped),
  Redis fixed-window rate limiting (auth, API, manual test checks), audit log for every mutation, correlation ids,
  generic 500 responses without stack traces, CSV formula-injection guard.

## Observability of SentinelOps itself

`/actuator/health` (public, liveness/readiness), and behind ops basic auth: health details (DB, Redis, `workers`),
`/actuator/metrics`, `/actuator/prometheus`, `/actuator/circuitbreakers`. Custom metrics include
`sentinel.checks.executed{result}`, `sentinel.checks.duration`, `sentinel.jobs.dispatched|recovered|stale|bulkhead_rejected`,
`sentinel.jobs.pending` (queue depth), `sentinel.worker.active_checks`, and `sentinel.circuitbreaker.state|transitions`.
Logs are structured JSON (`prod`/`json` profile) with `correlationId`, `userId` and `orgId` in MDC.

## Data model

```mermaid
erDiagram
    users ||--o{ organization_members : ""
    organizations ||--o{ organization_members : ""
    organizations ||--o{ organization_invitations : ""
    organizations ||--o{ api_keys : ""
    users ||--o{ refresh_tokens : ""
    organizations ||--o{ monitors : ""
    recovery_policies ||--o{ monitors : "optional"
    monitors ||--o{ monitor_checks : "high volume, retention"
    monitors ||--o{ monitor_check_rollups : "hourly"
    monitors ||--o{ incidents : ""
    incidents ||--o{ incident_events : "timeline"
    incidents ||--o{ recovery_executions : ""
    recovery_executions ||--o{ recovery_steps : ""
    organizations ||--o{ notification_channels : ""
    notification_channels ||--o{ notification_events : "outbox / history"
    organizations ||--o{ status_pages : ""
    status_pages ||--o{ status_page_monitors : ""
    status_pages ||--o{ status_page_announcements : ""
    organizations ||--o{ maintenance_windows : ""
    organizations ||--o{ audit_logs : ""
```

All tenant tables have composite indexes led by `organization_id`; `monitor_checks` is indexed by
`(monitor_id, started_at)` and `(organization_id, started_at)` for range aggregation. Schema changes are Prisma
migrations in `sentinelops-backend/prisma/migrations` (`0_init` is the original schema), applied by the one-shot
`migrate` container (`node dist/db/migrate.js`).
