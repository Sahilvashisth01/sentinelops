# SentinelOps: Java/Spring Boot → Node.js/TypeScript migration plan

Status: **Phase 1 (inspection and plan), awaiting approval.** No code has been changed.

## 1. What exists today (inventory)

| Item | Count / detail |
|---|---|
| Backend source | 140 Java files, about 9,100 lines, 21 packages |
| REST surface | 66 paths and 84 operations (see `docs/openapi.json`); public status page, Swagger, actuator |
| Database | 1 Flyway migration (`V1__core_schema.sql`): **22 tables, 29 indexes** (3 of them partial), FKs, unique constraints and check constraints |
| Redis keys | `sentinel:jobs:pending`, `sentinel:jobs:processing:<worker>`, `sentinel:jobs:dedup:<job>`, `sentinel:workers`, `sentinel:lock:<name>`, `sentinel:rl:<bucket>`, `sentinel:cache:*`, `sentinel:public-status:<slug>`, pub/sub channel `sentinel:events` |
| Background loops | Scheduler tick (1 s), dead-worker reaper (15 s), recovery runner (1 s), notification dispatcher (2 s), rollup refresh (5 min), retention cleanup (1 h) |
| Process roles | `SENTINELOPS_ROLE=all\|api\|worker` from one artifact |
| Real-time | STOMP over WebSocket at `/ws`. JWT checked on CONNECT, org membership on SUBSCRIBE `/topic/org.{id}`, fan-out across instances via Redis pub/sub |
| Tests | 16 classes (92 unit and 29 integration test executions, all passing), plus 15 Vitest tests and 1 Playwright E2E |

### Modules and responsibilities

| Java package | Responsibility | Notable behaviour that must survive |
|---|---|---|
| `auth` | Register, login, refresh, logout, me, change, forgot and reset password, verify email | BCrypt hashes. Refresh tokens are SHA-256 hashed, rotated, and reuse revokes the family. HttpOnly `so_refresh` cookie with SameSite=Strict, path `/api/auth`. Dev-token exposure flag |
| `security` | JWT filter, tenant resolver (`X-Organization-Id`), RBAC, rate-limit filter, SSRF guard | HS256 JWT with issuer and `typ=access`. Forged org header gives 403. Cross-tenant ids give 404. Redis fixed-window rate limits (auth, api, test-check) |
| `organization` | Orgs, members, roles, invitations, API keys | Last-admin protection, invitation token acceptance, hashed API keys |
| `monitor` | Monitor CRUD, pause/resume, bulk, duplicate, test, check history | Secrets AES-256-GCM encrypted (`base64("v1"‖iv‖ct+tag)`) and masked in responses. POST only when `safeIdempotentPost` |
| `scheduler` + `worker` | Claims due monitors, reliable Redis queue, workers | `FOR UPDATE SKIP LOCKED` claim under the Redis leader lock. `SET NX` dedup. `BLMOVE` pending→processing. Stale job skip. Reaper requeues jobs of dead workers. Bounded global and per-host concurrency |
| `monitoring` | HTTP probe, evaluation, classification, detection | SSRF check at DNS resolution time (rebinding-proof). Manual redirect revalidation. Response size cap. 13 failure types. Strict JSON parse. Detection under a monitor row lock: thresholds, degraded, flapping, maintenance windows. Idempotent `execution_id` insert |
| `incident` | Lifecycle, timeline, assign, comments, export | Partial unique index: one active incident per monitor. CSV export is audited |
| `recovery` | Policies, executions, steps, approvals | Allow-listed actions only (RETRY_HEALTH_CHECK, WEBHOOK, NOTIFY_TEAM) followed by VERIFY. Backoff with jitter, cooldown, timeout, approval, escalation. Non-idempotent webhook runs at most once. One active execution per incident (partial unique index). Circuit breaker per webhook |
| `notification` | Channels, rules, outbox, delivery, in-app inbox | Email, Slack, signed webhook and in-app. Dedup, cooldown, flapping suppression, retries with backoff, circuit breaker per channel |
| `analytics` | Overview, uptime, latency, incidents, recovery, per-monitor | All aggregation in SQL (`date_bin`, `percentile_cont`, `FILTER`). Raw data for ranges ≤48h, hourly rollups beyond. Retention |
| `statuspage` | Admin CRUD, announcements, public endpoint | Public DTO exposes no URLs or config. Cached in Redis |
| `maintenance`, `audit`, `websocket`, `resilience`, `ops`, `common`, `exception`, `config` | Maintenance windows, audit log, realtime, circuit breaker, ops metrics, crypto, pagination, error format, correlation IDs | Error body `{timestamp,status,code,message,path,correlationId,errors[]}`. Page body `{content,page,size,totalElements,totalPages}`. Nulls omitted from JSON |

## 2. Migration principles

1. **Non-destructive.** The Java backend stays untouched in `sentinelops-backend/`. The Node edition is built in a new folder, **`sentinelops-backend-node/`**. The Java compose file is kept as `docker-compose.java.yml` so both editions remain runnable.
2. **Same wire contract.** The same paths, methods, status codes, JSON shapes (including omitted nulls and ISO-8601 timestamps), cookie name and attributes, headers, and error codes. The React frontend should need **no changes**.
3. **Same database.** Prisma's baseline migration is the existing V1 SQL, verbatim, so every constraint and partial index survives. An existing Java-created database can be adopted in place with `prisma migrate resolve --applied 0_init`, so no data is lost. BCrypt hashes, AES-GCM secrets, refresh-token hashes and JWTs stay compatible. The two editions can even share a database during cutover.
4. **Port the tests along with the code.** Each Java test class gets a TypeScript twin before the phase is called done.

## 3. Technology mapping

| Concern | Java today | Node.js edition |
|---|---|---|
| HTTP framework | Spring Web MVC | **Express 5** with async handlers, `helmet`, `cookie-parser`, `cors` |
| Validation | Bean Validation | **Zod** schemas, one per DTO. Errors mapped to the same `VALIDATION_FAILED` + `errors[]` body |
| ORM / SQL | Spring Data JPA + JdbcTemplate | **Prisma 7** (`@prisma/adapter-pg`) for CRUD. `$queryRaw` tagged templates (always parameterised) for SKIP LOCKED, `ON CONFLICT`, row locks and analytics SQL |
| Migrations | Flyway | **Prisma Migrate**. `0_init` = V1 SQL verbatim (Prisma's schema can't express partial indexes, so they live in the SQL) |
| Auth | jjwt, Spring Security, BCrypt | `jsonwebtoken` (HS256, same claims), `bcryptjs` (reads existing `$2a$` hashes), Express middleware for auth, tenant and role |
| Crypto | JCA AES-GCM | `node:crypto` `aes-256-gcm`, same envelope format |
| Outbound HTTP (probes, webhooks) | Reactor Netty with a custom `AddressResolverGroup` | **Axios** on custom `http`/`https` Agents whose **`lookup` hook runs the SSRF guard on every resolved address** at connect time (rebinding-proof). `maxRedirects: 0` with manual redirect revalidation. Streamed body with a byte cap. Connect and total timeouts |
| Retries | Reactor retry and Spring Retry | **p-retry** (GET/HEAD probes only; never POST), plus a backoff+jitter helper for recovery and notifications |
| Scheduling | `@Scheduled` | Self-rescheduling `setTimeout` loops for the 1 s/2 s ticks (no overlap, drained on shutdown). **node-cron** for the hourly retention and rollup jobs |
| Concurrency | Bounded executors and semaphores | **p-limit** for the global bound plus a per-host semaphore map. Async I/O, no thread per monitor |
| Redis | Lettuce | **ioredis** (`BLMOVE`, Lua for lock release and rate limit, pub/sub) |
| WebSocket | Spring STOMP | **`ws`** with a small STOMP 1.2 frame layer (CONNECT, SUBSCRIBE, UNSUBSCRIBE, DISCONNECT, heart-beats, ERROR) at `/ws`. The frontend's `@stomp/stompjs` client keeps working unchanged |
| Email | Spring Mail | **nodemailer** |
| OpenAPI | springdoc | `@asteasolutions/zod-to-openapi` generated from the same Zod schemas, served by `swagger-ui-express` at `/swagger-ui.html` and `/v3/api-docs` |
| Actuator / metrics | Spring Actuator + Micrometer | `/actuator/health` (DB, Redis, workers, queue), `/actuator/prometheus` and `/actuator/metrics` via **prom-client**, behind the same ops basic auth |
| Logging | Logback JSON + MDC | **pino** JSON logs, correlation id via `AsyncLocalStorage`, sensitive headers redacted |
| Graceful shutdown | Spring lifecycle | SIGTERM handler: stop accepting, stop dispatch loops, drain in-flight checks (bounded), close Prisma and Redis |
| Tests | JUnit 5, Mockito, Spring Boot Test, Testcontainers, WireMock | **Vitest** + **Supertest**, **testcontainers** (with the same `SENTINELOPS_TEST_DB_URL` local fallback), an in-process programmable HTTP mock server in place of WireMock |

## 4. Target layout

```
sentinelops-backend-node/
  prisma/schema.prisma, prisma/migrations/0_init/migration.sql
  src/
    main.ts                 # role switch: api | worker | all
    config/                 # env parsing (Zod), logger, prisma, redis
    common/                 # crypto, hashing, pagination, time range, errors, http helpers
    security/               # jwt, auth/tenant/role middleware, rate limiter, ssrf/
    auth/ organization/ monitor/ monitoring/ scheduler/ worker/
    incident/ recovery/ notification/ analytics/ statuspage/
    maintenance/ audit/ websocket/ resilience/ ops/
  test/unit/  test/integration/  test/support/
  Dockerfile  package.json  tsconfig.json  vitest.config.ts
```

Each module keeps the Java split of `routes.ts` (controller), `service.ts`, `schemas.ts` (DTOs) and `repository.ts` where raw SQL is needed.

## 5. Phases and verification gates

| Phase | Work | Gate (must actually run) |
|---|---|---|
| 2 Foundation | Project, config, logger, Prisma, Redis, error handler, correlation id, health | `tsc`, server boots, `/actuator/health` UP |
| 3 Database | `schema.prisma` via `db pull` from the Flyway schema, baseline `0_init`, adoption path for existing DBs | Fresh migrate works. Existing Java DB adopted without data loss (verified with the demo DB copy) |
| 4 Auth + REST | All 84 operations with RBAC and tenant isolation | Ported AuthSecurity, RateLimit and TenantIsolation tests. Contract diff of JSON shapes vs. the Java edition |
| 5 Monitoring | SSRF-safe Axios client, evaluator, classifier, scheduler, queue, workers | Ported SsrfGuard, StatusCodeMatcher, FailureClassifier and MonitoringProbe (15 mock-server scenarios incl. DNS rebinding) and Concurrency tests |
| 6 Incidents, alerts, recovery | Detection engine, incident lifecycle, outbox dispatcher, channels, recovery runner, circuit breakers | Ported Detection, Recovery, RecoveryPolicy and CircuitBreaker tests |
| 7 Redis + WebSocket | Locks, dedup, cache, pub/sub fan-out, STOMP layer | Ported StompAuth test plus a live STOMP client test across two processes |
| 8 Frontend | Point Vite/Nginx at the Node backend; fix any contract gaps | 15 Vitest tests, `npm run build`, manual pass on every page |
| 9 Tests + failure drills | Full suite plus chaos drills: target down/slow, 3 workers on one monitor, duplicate incidents, **Redis stopped**, **Postgres stopped**, **worker `kill -9` and restart**, failing recovery webhook | All tests green, each drill's outcome recorded in the README |
| 10 Docker + docs | Node Dockerfile, compose switched to Node (Java kept as `docker-compose.java.yml`), README rewrite for the Node edition | `docker compose config`. Playwright E2E against the Node backend. `docker compose up` (see blocker below) |

## 6. Risks and decisions

- **WebSocket protocol.** Keeping STOMP over `ws` means zero frontend change. Socket.IO would force a rewrite of `RealtimeContext` and its fallback logic. **Plan: `ws` + STOMP.**
- **Prisma and advanced SQL.** Partial unique indexes, `SKIP LOCKED`, `ON CONFLICT DO NOTHING`, `percentile_cont` and `date_bin` aren't expressible in Prisma's query API. These stay as raw parameterised SQL, just as the Java edition uses JdbcTemplate for them. Prisma drift detection is checked so it never tries to drop the partial indexes.
- **Axios and SSRF.** Validation must happen in the Agent's `lookup` hook, not just before the request. Otherwise DNS rebinding bypasses it. Axios's proxy env support is disabled (`proxy: false`) for probes so `HTTP(S)_PROXY` can't route around the guard.
- **Single-threaded event loop.** Response parsing (JSON, body regex) is bounded by the existing size cap (default 1 MB), so a large body can't stall the loop.
- **Docker Compose startup cannot be verified in this sandbox.** Docker Hub returns 429, and the ECR mirror's CDN host is blocked by the session's network allowlist. I'll validate the compose files and run everything natively against local Postgres and Redis. Running `docker compose up` needs either your machine or an environment with Docker Hub access.
- **Scope estimate.** About 8,000 lines of TypeScript plus about 2,000 lines of tests. I'll report at the end of each phase with files changed and real test output.

## 7. Progress log

### Phase 2: Node.js backend foundation (done)

The new code is in `sentinelops-backend-node/`. The Java backend is untouched.

| Area | Files |
|---|---|
| Project | `package.json` (Express 5, Prisma 7 + adapter-pg, ioredis, Zod 4, pino, prom-client...), `tsconfig*.json`, `vitest.config.ts`, `prisma.config.ts`, `prisma/schema.prisma` (datasource and generator only; models come in phase 3) |
| Config | `src/config/env.ts`: Zod-validated env with the same variable names and defaults as `application.yml`. `DATABASE_URL` replaces the JDBC `DB_URL`/`DB_USERNAME`/`DB_PASSWORD` |
| Logging / context | `src/config/logger.ts` (pino JSON, secret redaction, correlation id mixin), `src/config/context.ts` (AsyncLocalStorage, replaces MDC) |
| Infra clients | `src/config/prisma.ts`, `src/config/redis.ts` (fail-fast commands, reconnect with backoff) |
| Common | `src/common/{errors,crypto,hashing,pagination,timeRange,json,lifecycle}.ts` |
| HTTP | `src/http/{app,correlation,errorHandler}.ts`: helmet (same CSP), CORS, `X-Correlation-Id`, Spring-identical error and page bodies, nulls omitted |
| Ops | `src/ops/{routes,health,metrics}.ts`: `/actuator/health` (+liveness/readiness), `/actuator/prometheus`, `/actuator/metrics`, `/actuator/info`, ops basic auth, same `sentinel_*` metric names |
| Coordination | `src/coordination/distributedLock.ts` (SET NX PX and compare-and-delete Lua) |
| Bootstrap | `src/bootstrap/{context,server}.ts`, `src/main.ts`: roles api, worker and all. A worker-only process exposes only the ops endpoints. SIGTERM triggers a graceful shutdown |

Verification (actually run):
- `tsc --noEmit` and `npm run build` pass.
- `npm audit` reports 0 vulnerabilities. Prisma CLI's `effect` dependency is pinned to the patched 3.22.x.
- Unit tests: **48/48 passed**, covering config, crypto (including decrypting a Java-produced ciphertext, and Java decrypting a Node-produced one), hashing, pagination, time ranges, the HTTP error contract, security headers, CORS, ops endpoints and auth, metrics, lifecycle and health timeouts.
- Integration tests: **8/8 passed** both against local PostgreSQL 16 and Redis 7 and in Testcontainers mode. They cover Prisma raw SQL, health, lock semantics, a 25-way lock race, outage behaviour, and spawning a worker process and stopping it with SIGTERM (exit code 0).
- Manual check: the server started while Postgres and Redis were down. Health reported 503 DOWN, and the server recovered on its own once both came back.

### Phase 3: database schema and Prisma migrations (done)

**Schema migrated:** all 22 tables are preserved with identical structure: `users`, `organizations`, `organization_members`, `organization_invitations`, `refresh_tokens`, `api_keys`, `recovery_policies`, `monitors`, `monitor_checks`, `monitor_check_rollups`, `maintenance_windows`, `incidents`, `incident_events`, `recovery_executions`, `recovery_steps`, `notification_channels`, `notification_events`, `in_app_notifications`, `status_pages`, `status_page_monitors`, `status_page_announcements` and `audit_logs`.

A catalog comparison (columns with type, length, precision, nullability and default; constraint definitions; full index definitions; sequences) shows the Prisma-migrated database and the database the Java edition created with Flyway are **identical**:
- 22 tables
- 289 columns
- 120 constraints: primary keys, 46 foreign keys with their ON DELETE rules, unique constraints and 40 CHECK constraints
- 63 indexes, including the partial and expression indexes
- 2 sequences

| File | Purpose |
|---|---|
| `prisma/migrations/0_init/migration.sql` | Baseline: the Flyway `V1__core_schema.sql`, verbatim, wrapped in `BEGIN; … COMMIT;` |
| `prisma/migrations/migration_lock.toml` | Prisma provider lock |
| `prisma/schema.prisma` | 22 models: PascalCase models and camelCase fields, mapped to the original table and column names with `@@map`/`@map`. Named, typed relations with the original ON DELETE rules and `onUpdate: NoAction` |
| `src/db/migrate.ts` | Migration runner (`npm run db:migrate`, container entrypoint), described below |
| `src/db/primitives.ts` | SQL that Prisma's query API can't express: SKIP LOCKED claim, idempotent check insert, incident number allocation, monitor row lock. Equivalent to the Java native queries |
| `src/db/enums.ts` | TypeScript unions mirroring every CHECK-constrained enumeration |
| `test/fixtures/java-flyway-schema.json` | Catalog snapshot of the Java/Flyway database (the parity reference) |
| `scripts/schema-snapshot.mts` | Produces such snapshots (`npm run db:snapshot <url> <file>`) |

The migration runner is serialized with a Postgres advisory lock, so containers starting together migrate one at a time. It handles each starting state differently:
- **Empty database:** `migrate deploy` creates everything.
- **Prisma-managed database:** only pending migrations are applied.
- **Database created by the Java edition:** the runner verifies that `flyway_schema_history` contains exactly V1 with checksum `2022027400`, and that all 22 tables exist. It then marks `0_init` as applied **without executing any DDL**, and deploys later migrations. `flyway_schema_history` is kept as a historical record.
- **Anything else** (unknown Flyway history, missing tables, or tables without any migration history): the runner refuses rather than guessing.

**Differences from the Java schema**
- **Physical schema:** none.
- **Migration bookkeeping:** `_prisma_migrations` replaces Flyway. Adopted databases keep `flyway_schema_history`, and fresh installs don't have it.
- **Not expressible in the Prisma schema:** Prisma's schema language can't represent the 40 CHECK constraints, the 2 expression indexes (`lower(email)`) or the 5 partial indexes. They exist only in the SQL migration and are enforced by PostgreSQL. Prisma ignores them when diffing, so `migrate diff` reports **no drift**. One consequence: Prisma Client can't `findUnique` by e-mail. Case-insensitive look-ups will use `lower(email)` SQL, as the Java edition did.
- **Transactions:** Prisma Migrate does **not** run a migration file in a transaction. I verified this: a failing statement left earlier DDL behind. Every migration in this project therefore starts with `BEGIN;` and ends with `COMMIT;`, and a test enforces that.
- **Client-side defaults:** `@default(uuid())` and `@updatedAt` are generated by Prisma Client and don't change the database. The Java edition also generated these values in the application.
- **Packaging:** the Prisma CLI is a runtime dependency, because the container runs `migrate deploy` on start.

**Verification (actually run)**
- **Integration tests (`npm run test:integration`): 48/48 passed** in both modes:
  - **Testcontainers** (default): `postgres:16-alpine` and `redis:7-alpine` containers.
  - **Local services**: PostgreSQL 16 and Redis 7, via `SENTINELOPS_TEST_DATABASE_URL`.
- **Unit tests: 40/40 passed** (88 in total).

What the new integration suites cover:
- **`schema.test.ts`**: catalog equals the Java snapshot; partial, expression and check constraints present; baseline recorded.
- **`constraints.test.ts`**:
  - Unique constraints: case-insensitive e-mail, per-org names, slugs and memberships.
  - Partial unique indexes: one active incident per monitor, and one in-flight recovery per incident.
  - Idempotency: check insert by execution id, notification dedup key.
  - CHECK violations; same defaults as the Java edition.
  - Delete rules: CASCADE through tenant data, SET NULL on user deletion.
  - Integrity errors map to the 409 response.
- **`transactions.test.ts`**:
  - Rollback on thrown errors, on constraint failures and for batched transactions.
  - Gap-free concurrent incident numbering.
  - Exactly one incident when 12 workers race.
  - The row lock serializes detection with no lost update.
  - SKIP LOCKED: each monitor is claimed exactly once across 6 concurrent schedulers; a rolled-back claim is re-claimable; locked rows are skipped without blocking.
- **`migrations.test.ts`**:
  - Fresh install, idempotent re-run, 3 concurrent runners, and no drift.
  - Adopting a Flyway database: row counts, catalog and AES-encrypted secrets unchanged.
  - Refusal cases.
  - A failing migration leaves no partial changes, blocks further deploys, and recovers via `migrate resolve --rolled-back`, then fix and redeploy.
  - A generated down script returns an applied migration to the baseline.
  - Every migration file is wrapped in a transaction.
- **`coordination.test.ts`**:
  - The Java job and execution-id wire formats.
  - Redis dedup.
  - A duplicate job after a Redis flush still yields exactly one stored check.
  - Leader lock, plus SKIP LOCKED exclusivity while Redis is unreachable.
  - State survives a Redis flush.

**Live data check (manual).** I cloned the running Java demo database and ran `npm run db:migrate` on the copy. The runner detected the Flyway state and baselined it. All 18 data-bearing tables kept identical row counts, the MD5 of every `monitor_checks` and `incidents` row was unchanged, and the catalog stayed identical. Prisma Client read the data back, including relations, and decrypted all 4 secrets the Java app had encrypted.

### Phase 4: authentication and REST API (done)

**Endpoints.** All 84 operations of the Java OpenAPI document (`docs/openapi.json`) exist in the Node backend with the same
method and path, and no extra operations were added (checked by `test/integration/contract.test.ts`). Three of them are
wired to the engines that arrive later and are registered through router hooks:
`POST /api/monitors/test` and `POST /api/monitors/{id}/test` (Phase 5, monitoring probe) and
`POST /api/notifications/channels/{id}/test` (Phase 6, notification delivery). Every call in the React client's
`services/index.ts` resolves to a Node route.

**Authentication.** HS256 JWT access tokens with the Java claims (`sub`, `email`, `typ=access`, `iss=sentinelops`,
`jti`, 15 min); opaque refresh tokens in the `so_refresh` cookie (httpOnly, SameSite=Strict, path `/api/auth`),
stored as SHA-256, rotated on every use, family revoked on reuse (the revocation commits before the 401); BCrypt cost 12
(`$2a$` hashes from Java verify); `X-API-Key` keys (`so_…`, SHA-256, org-bound role); e-mail verification, password reset
(single-use, revokes sessions), profile, change password. Java-issued access tokens and password hashes are accepted.

**Authorization.** Same filter order as Spring Security (authenticate → rate limit → authorize → body parsing);
`X-Organization-Id` tenant resolution with the Redis membership cache (Java key format, evicted after commit);
VIEWER < MEMBER < ADMIN checks in every handler; organization path endpoints answer 404 to non-members; every query is
filtered by the tenant's organization id.

**Validation and errors.** Zod schemas reproduce the Bean Validation rules and messages (`must not be blank`,
`size must be between…`, `must not be null`…), the error body (`timestamp,status,code,message,path,correlationId,errors[]`),
405/404/400 "Malformed request", 409 for constraint races and optimistic-lock conflicts, Jackson-style null omission.

**Files created.** `src/security/*` (jwt, authenticate, principal, rateLimiter, tenant, ssrf), `src/auth/*`,
`src/organization/*`, `src/audit/*`, `src/monitor/*`, `src/monitoring/{statusCodes,headers}.ts`, `src/incident/*`,
`src/recovery/*`, `src/notification/{mailer,notificationService,routes}.ts`, `src/analytics/*`, `src/statuspage/*`,
`src/maintenance/*`, `src/realtime/eventPublisher.ts`, `src/docs/openapi.ts`, `src/http/{router,validation}.ts`,
`src/bootstrap/modules.ts`; tests `test/integration/{auth,contract,tenancy,monitors,incidents-recovery,workspace,analytics,errors}.test.ts`,
`test/unit/{ssrf,monitorRules}.test.ts`, `test/support/{seed,shapes}.ts`.

**Frontend compatibility.** `test/support/shapes.ts` reads the React app's TypeScript interfaces and asserts that every
response carries each always-present field with a compatible JSON type (Monitor, MonitorSummary, Check, IncidentSummary,
IncidentDetail, TimelineEntry, RecoveryPolicy, RecoveryExecution, RecoveryStats, NotificationChannel, Delivery,
InAppNotification, Overview, Uptime/Latency/Incident/Recovery analytics, MonitorPerformance, StatusPage, Announcement,
PublicStatus, AuditLog, MaintenanceWindow, Organization, Member, Invitation, Page).

**Bugs found by the tests and fixed.** (1) Sorting monitor and incident lists returned 500 (Prisma rejects `nulls`
ordering on non-nullable columns); now uses PostgreSQL's default null ordering, like Hibernate. (2) Optional date fields
(`startsAt`/`endsAt` on announcements) were rejected when omitted; required date fields now report `must not be null`.

**Test results (2026-12-18).** `tsc --noEmit` clean. Full suite 230/230 passed (21 files: 9 unit, 12 integration) both
against local PostgreSQL 16 + Redis 7 and against Testcontainers (postgres:16-alpine, redis:7-alpine). The unchanged
React test suite: 15/15. Smoke boot: migrate an empty database, start the API role, register over HTTP, serve
`/v3/api-docs`.

**Open items.** The three test endpoints above (Phases 5–6). Docker Hub still rate-limits the node and nginx images here
(Phase 10).

### Phase 5: monitoring engine and workers (done)

**Execution flow.** `MonitorScheduler.tick` (API role, every `SCHEDULER_TICK_MS`, behind the Redis `scheduler` lock) claims
due monitors in PostgreSQL with `FOR UPDATE SKIP LOCKED`, advancing `next_check_at` in the same statement, and enqueues one
job `"<monitorId>|<slotEpochSeconds>"` per claimed slot (`SET NX EX` dedup marker + `LPUSH sentinel:jobs:pending`).
`MonitoringWorker` (worker role) moves jobs atomically with `BLMOVE` into `sentinel:jobs:processing:<workerId>`, runs at most
`MAX_CONCURRENT_CHECKS` checks at once and at most `MAX_CONCURRENT_PER_HOST` per target host, takes the Redis
`inflight:<monitorId>` lock, executes the check, persists it and acknowledges the job. Stale jobs (older than
2 × interval + 60 s) and paused/deleted monitors are skipped. A dead-worker reaper (node-cron, every 15 s) returns the
processing list of any worker whose 30 s heartbeat key expired. Same Redis keys as the Java edition.

**HTTP probe.** `SafeHttpClient` (axios): validating DNS `lookup` hook on the agents (every connected address passes
`SsrfGuard.checkResolved`, so DNS rebinding cannot slip in), no proxy, manual redirects (each hop re-validated, max
`SSRF_MAX_REDIRECTS`), connect timeout (`CONNECT_TIMEOUT_MS`), whole-request deadline (monitor `timeoutMs`, covering body
download), response cap (`MAX_RESPONSE_BYTES`, decompressed), 64 KB body capture, Java User-Agent.
`checkEvaluator` ports the Java rules and messages (status expression, `HTTP_5XX` vs `UNEXPECTED_STATUS`, body text,
strict JSON + JSONPath via jsonpath-plus in its safe-eval mode, `HIGH_LATENCY` → DEGRADED). `failure.ts` maps Node error
codes to the 15 Java failure types and sanitises messages.

**Retries.** `CheckRunner` retries GET/HEAD checks up to `retryCount` times with p-retry: exponential backoff with jitter,
delay n = `retryDelayMs × 2^(n-1) × random[1,2)`, capped at 30 s. POST checks and SSRF-blocked targets are never retried.

**Persistence and detection.** `DetectionEngine.recordScheduledCheck` locks the monitor row, inserts the check with
`ON CONFLICT (execution_id) DO NOTHING` (execution id `<monitorId>:<slot>`; duplicates change nothing) and applies the
Java state machine (PENDING/UP/DEGRADED/DOWN, failure/recovery/degraded thresholds, flapping, maintenance suppression),
bumps the optimistic-lock version, and publishes `MONITOR_STATUS_CHANGED` / `METRICS_UPDATED` after commit. Incident
creation/resolution is called through the `IncidentLifecycle` interface; until Phase 6 a placeholder logs instead.

**Test endpoints.** `POST /api/monitors/test` (draft; optional `existingId` reuses stored secrets; nothing persisted) and
`POST /api/monitors/{id}/test` (MANUAL check row + `MONITOR_TESTED` audit; health state unchanged). MEMBER role, `test`
rate-limit bucket, Java `TestResult` body.

**Process roles.** `api` runs the scheduler and reaper, `worker` runs the worker (own blocking Redis connection) and serves
only health/metrics, `all` runs both. The `workers` health component reports queue depth, registered workers, active checks
and heartbeat freshness. SIGTERM drains running checks (up to 25 s), returns untouched jobs, deregisters, then closes Redis
and PostgreSQL.

**Files.** New: `src/monitoring/{failure,safeHttpClient,checkEvaluator,checkRunner,detectionEngine,monitorTester,routes}.ts`,
`src/scheduler/{jobQueue,monitorScheduler}.ts`, `src/worker/monitoringWorker.ts`; tests `test/unit/probe.test.ts`,
`test/integration/{detection,engine,monitor-test-endpoints}.test.ts`, `test/support/target.ts`. Changed:
`src/bootstrap/modules.ts`, `src/main.ts`, `package.json` (jsonpath-plus), `test/support/app.ts`, `test/integration/contract.test.ts`.

**Differences from Java.** (1) Retry delays grow exponentially with jitter (Java: fixed `retryDelayMs`), as requested.
(2) JSONPath is evaluated by jsonpath-plus instead of Jayway; ordinary paths behave the same, number formatting differs for
values like `1.0` (Node prints `1`). (3) Java's 30 s socket read-idle timeout is replaced by the whole-request deadline plus
a 30 s idle timeout on pooled sockets.

**Test results (2026-12-18).** Full suite 271/271 passed (25 files) against local PostgreSQL 16 + Redis 7 and against
Testcontainers. New: probe 17 (healthy, 4xx, 5xx, refused, DNS via injected and system resolver, timeout, slow/DEGRADED,
body/JSON checks, gzip, oversized, reset, redirects, rebinding, credentials, retry backoff, POST no-retry, HEAD,
40 concurrent checks), detection 9, engine 10 (end-to-end scheduling, 3 workers + 3 schedulers on 30 monitors, duplicate
delivery, in-flight lock, stale/inactive/malformed jobs, concurrency caps, graceful drain, kill -9 of a worker process and
recovery, SIGTERM exit, Redis killed and restarted under a live worker), test endpoints 5. Live run with separate API and
worker processes against the demo API: checks every 10 s, DOWN after 2 failing checks (each retried once), UP after 2
successes, clean SIGTERM shutdown.

**Open items.** Incident records are created from Phase 6 on. The connect-timeout path is covered by a classifier unit test
only (no blackhole address is reachable from this sandbox). In the crash test the 30 s heartbeat expiry is simulated by
deleting the heartbeat key.

### Phase 6: incidents, alerts and recovery workflows (done)

**Incident lifecycle.** `IncidentEngine` (`src/incident/incidentLifecycle.ts`) replaces the Phase 5 placeholder behind the
`IncidentLifecycle` interface and ports the Java "system lifecycle" exactly: `openOrUpdate` (one incident per outage; a
DEGRADED incident is upgraded in place to DOWN with an `ESCALATED` timeline entry and severity raise), `recordOngoingFailure`
(failed-check counter, `FAILURE_CHANGED` entry), `autoResolve` (resolution note, duration, recovery cancellation, system
audit), plus `escalate`, `recordRecovery`, `addSystemEvent` for the recovery engine. Severity follows the Java
`SeverityPolicy` (network/DNS/TLS/timeouts → CRITICAL, 5xx/unexpected status/malformed → MAJOR, content/latency → WARNING,
SSRF-blocked → INFO, DEGRADED → WARNING). All calls run in the detection transaction with the monitor row locked; the
partial unique index `ux_incidents_active_monitor` is the database-level backstop. Incident numbers come from the
per-organization counter row (gap-free under concurrency). Manual acknowledge/assign/investigate/resolve/close, comments and
CSV export are the Phase 4 endpoints, unchanged. Maintenance windows and flapping behave as in Java.

**Alerts.** `NotificationEngine` (`src/notification/notificationEngine.ts`) ports `notifyIncident`: per enabled channel it
applies monitor routing, minimum severity and the open/resolve/escalation toggles, deduplicates on
`<channel>:<incident>:<event>` (existence check + `ON CONFLICT (dedup_key) DO NOTHING`), suppresses open alerts for flapping
monitors and inside the channel cooldown (rows are still recorded as `SUPPRESSED`), and writes in-app notifications for
opted-in members. Generation runs inside the incident transaction under a `SAVEPOINT`, so a failure while generating alerts
never rolls back the incident. Delivery is the outbox dispatcher (API role, every `NOTIFICATION_POLL_INTERVAL_MS`): claim
with `FOR UPDATE SKIP LOCKED` and a 60 s lease, send outside any transaction through a per-channel circuit breaker, then
`SENT` (+ `ALERT_DELIVERED` event and audit) or `FAILED` with full-jitter backoff (2 s to 10 min) until `max_attempts`
(then `ALERT_DELIVERY_FAILED` audit). Channel senders (`channelSenders.ts`) are the Java ones: SMTP e-mail, Slack incoming
webhook and generic webhook with `X-SentinelOps-Signature: sha256=HMAC`, all webhooks through the SSRF-safe client with no
redirects and an 8 s deadline. `POST /api/notifications/channels/{id}/test` (MEMBER) sends a real test message and returns
`{delivered, status, error}`; failures are reported, never faked. "Alert acknowledgement" is incident acknowledgement plus
in-app read/mark-all-read, as in Java (Java has no per-delivery acknowledgement, so none was added).

**Recovery.** `RecoveryService.onIncidentOpened` (inside the incident transaction) applies the monitor's policy: enabled
check, minimum severity, one active execution per incident, per-monitor cooldown, `PENDING_APPROVAL` when approval is
required (ADMIN approve/reject from Phase 4, row-locked so a double click applies once), otherwise `SCHEDULED` after the
initial delay. `RecoveryRunner` (worker role) claims due executions with `FOR UPDATE SKIP LOCKED` and a 600 s lease, takes
the Redis lock `recovery:<incident>`, and runs one phase: actions (allowlist only: `RETRY_HEALTH_CHECK`, `WEBHOOK`,
`NOTIFY_TEAM`; no commands or scripts), then verification checks stored as `VERIFICATION` rows. Success resolves the incident
(`RECOVERED`) and moves the monitor to UP; failure retries with `base × multiplier^(n-1)` (capped) ±20 % jitter, then
escalates (incident → CRITICAL, escalation alert) or ends `FAILED`. Every action is a `recovery_steps` row and every state
change an incident timeline entry. Action time is bounded by `actionTimeoutSeconds`. Non-idempotent webhooks run once per
incident: the attempt counter is persisted before acting, so a replay after a crash is a new attempt and skips them.

**Other background work.** `MaintenanceJobs` ports the Java rollup refresh (every `ROLLUP_INTERVAL_MS`) and retention
(batched 5000-row deletes per organization retention, expired refresh tokens), each behind a Redis job lock (API role).
`CircuitBreakerRegistry` (per process) is exposed at `/actuator/circuitbreakers` (ops credentials) and as Prometheus metrics.

**Files.** New: `src/incident/incidentLifecycle.ts`, `src/notification/{notificationEngine,channelSenders}.ts`,
`src/recovery/recoveryRunner.ts`, `src/resilience/circuitBreaker.ts`, `src/analytics/maintenanceJobs.ts`; tests
`test/unit/alerting.test.ts`, `test/integration/{incident-lifecycle,alerts,recovery,outages-phase6,workflow-e2e,maintenance-jobs}.test.ts`,
`test/support/wait.ts`. Changed: `src/bootstrap/{modules,context,server}.ts` (wiring, roles, actuator endpoint),
`src/recovery/recoveryService.ts` (`onIncidentOpened`), `src/monitoring/detectionEngine.ts` (placeholder removed),
`src/coordination/distributedLock.ts` (`acquire` tells "held" from "Redis down"), `src/notification/{mailer,routes}.ts`,
`src/db/enums.ts` (`severityAtLeast`), `test/integration/contract.test.ts` (no deferred endpoints left).

**Differences from Java.**
1. Alert delivery holds no database transaction during the HTTP/SMTP call; the attempt counter is stored before sending, so
   a process that dies mid-send uses up an attempt instead of looping.
2. Alert generation runs under a savepoint (Java: same transaction, so an alert failure would have rolled back the incident).
3. A channel test row is inserted as `SENDING` with a lease so the dispatcher cannot deliver it twice.
4. SMTP failures report nodemailer's error code (`SMTP delivery failed: EAUTH`) instead of the Java exception class name.
5. Recovery runner: when another process holds the incident lock it hands the claim back (retry in 5 s) instead of leaving
   it `RUNNING` until the 10-minute lease expires; when Redis is down it continues under the PostgreSQL claim (Java waited for
   the lease to expire). A replayed last attempt never exceeds `maxAttempts`. A process never runs the same execution twice.
6. Cooldown timeline timestamps are ISO-8601 with milliseconds.
7. New: a node-cron job logs a warning when alert deliveries are more than 5 minutes overdue.

**Test results (2026-12-18).** Full suite 323/323 passed (32 files) against local PostgreSQL 16 + Redis 7, and 323/323
against Testcontainers (postgres:16-alpine, redis:7-alpine). New tests (52): unit 12 (circuit breaker states, backoff
bounds, severity policy, subjects/bodies, Slack/webhook/e-mail senders incl. HMAC and error mapping); incident lifecycle 10
(threshold, dedup, failure change, auto-resolve and reopen, DEGRADED→DOWN upgrade, maintenance, flapping, 24 concurrent
results from two processes → one incident, duplicate execution ids, gap-free numbering, manual lifecycle, savepoint
rollback keeps the incident); alerts 14 (fan-out to webhook + e-mail, routing filters, concurrent dedup, cooldown and
flapping suppression, retries/backoff/exhaustion, manual retry, circuit breaker open → half-open → closed, disabled channel,
two racing dispatchers deliver each alert once, crashed-dispatcher lease, test endpoint success/HTTP/SMTP/refused/SSRF,
RBAC and tenancy); recovery 11 (full recovery, backoff + jitter + escalation, idempotent vs non-idempotent webhook, action
timeout, approval/rejection/double approval and RBAC, min severity/disabled/cooldown, races between two processes and a
lease expiry mid-attempt, crash replay, cancellation on resolution, unsafe configuration rejected, graceful drain);
outages 2 (PostgreSQL unplugged through a TCP proxy and restored: nothing lost, alerts and recovery resume; Redis killed:
incident, alerts and recovery complete on PostgreSQL alone); maintenance jobs 2; end-to-end 1 (all engines running
unattended: outage → incident → alerts → webhook → verification → resolved). Live run with separate API and worker
processes against the demo API: channel test delivered; outage detected after 2 checks; incident #1 (MAJOR) opened;
`INCIDENT_OPENED`, `RECOVERY_STARTED`, `RECOVERY_SUCCEEDED` delivered to the alert webhook; signed recovery webhook called
once; 2 verification checks passed; incident resolved as RECOVERED after 15 s; clean SIGTERM shutdown of both processes.

**Open items.** Slack delivery is covered by unit tests with a fake HTTP client only (no real Slack workspace from this
sandbox); e-mail by the in-memory mail sender and the SMTP error path, not a real SMTP server. WebSocket delivery of the
realtime events to browsers is Phase 7 (events are already published to Redis and verified there).

### Phase 7: Redis coordination, ws + STOMP real-time layer (done)

**Features completed**
- STOMP 1.0/1.1/1.2 broker on the `ws` library at `/ws`, sharing the API's HTTP server (no Socket.IO). It keeps the Java contract: `Authorization: Bearer` on CONNECT, `/topic/org.<orgId>` destinations, membership check on every SUBSCRIBE, SEND rejected, 10 s/10 s heart-beats, 16 KB inbound frames, slow consumers (512 KB buffered) disconnected, Origin checked against `CORS_ALLOWED_ORIGINS` or same-origin.
- Typed sub-topics in addition to the Java destination: `/topic/org.<id>.monitors`, `.incidents`, `.alerts`, `.recovery`.
- Sessions end when their access token expires (`ERROR: Access token expired`), and memberships of live subscriptions are re-checked every 60 s (`ERROR: Membership revoked`). Per-user session limit (20) and per-session subscription limit (32).
- Cross-process fan-out with Redis Pub/Sub on `sentinel:events` (unchanged channel), plus a capped Redis Stream `sentinel:events:log` (≈10,000 events) written atomically with the PUBLISH by one Lua script. The stream id becomes the event `id`.
- Missed-event recovery: a client re-subscribes with `x-last-event-id`; the node replays that organization's later events (marked `x-replay:true`, filtered by topic) and then continues live without duplicates. If the range is gone (trimmed, Redis restarted, more than 500 events, Redis down) the client gets a `RESYNC` message and re-reads over REST.
- Redis outage handling: publishing degrades to "not published" (logged) and never fails the caller; WebSocket sessions stay open; ioredis re-subscribes on reconnect; the node then replays what its stream still has and sends `RESYNC` to all clients.
- New events: `ALERT_FAILED` (each failed delivery attempt, with `exhausted`), `RECOVERY_UPDATED` (verification scheduled, retry scheduled, approved, rejected).
- Frontend (`RealtimeContext`): refreshes the access token before (re)connecting when it expires within 30 s, tracks the newest event id and sends it on re-subscribe, drops duplicate ids, re-reads everything on `RESYNC`, no toasts for replayed history, new toasts for recovery results and exhausted alert deliveries. The header indicator now shows Connecting, Live, Reconnecting or Polling (polling every 15 s whenever the socket is not live, as before).

**Architecture and event flow**
```
 service code ── $transaction commits ──> EventPublisher (Lua: XADD stream + PUBLISH channel)
                                                   │ Redis
            ┌──────────────────────────────────────┴───────────────────────────┐
     API node 1: RealtimeRelay (SUBSCRIBE) ─> dedup by id ─> StompBroker ─> its own clients
     API node 2: RealtimeRelay (SUBSCRIBE) ─> dedup by id ─> StompBroker ─> its own clients
     reconnecting client ── SUBSCRIBE x-last-event-id ──> XRANGE replay (or RESYNC)
```
- Events are published only after the PostgreSQL transaction commits (pending-event lists, verified for every publisher in Phase 6 and tested again here with a failing transaction). PostgreSQL stays the source of truth; an event only tells the client which REST data to re-read, so out-of-order arrival is harmless.
- Each node delivers only to its own sockets, so N API nodes never deliver one event twice to a client.
- Shutdown order: broker closes sessions with 1001 "Server shutting down" (clients reconnect and replay), relay unsubscribes, HTTP server closes, then Redis and Prisma.

**Files**
- New: `src/realtime/stompFrames.ts` (codec), `topics.ts` (destinations, event-id ordering), `stompBroker.ts`, `realtimeRelay.ts`, `realtimeModule.ts` (wiring, health component `realtime`).
- Changed: `eventPublisher.ts` (stream + id), `main.ts` (broker on the API role), `config/env.ts` (`WS_HEARTBEAT_MS`, `WS_MAX_SESSIONS_PER_USER`, `WS_MEMBERSHIP_RECHECK_MS`, `REALTIME_REPLAY_LIMIT`), `security/jwt.ts` (`verify()` returns expiry), `ops/metrics.ts` (`sentinel_realtime_sessions`, `sentinel_realtime_messages_total{outcome}`), `notificationEngine.ts`, `recoveryRunner.ts`, `recoveryService.ts`, `incidentLifecycle.ts`.
- Frontend: `src/realtime/eventStream.ts` (new), `src/contexts/RealtimeContext.tsx`, `src/components/layout/AppShell.tsx`, `src/types/index.ts`.
- Tests: `test/unit/stomp.test.ts`, `test/integration/realtime.test.ts`, `test/integration/realtime-outages.test.ts`, `test/support/realtime.ts`; `test/integration/workflow-e2e.test.ts` now follows the workflow through a STOMP client; frontend `src/test/realtime.test.tsx`; Playwright `e2e/realtime.spec.ts`.

**New test cases (all run, all passing)**
- Unit (12): frame parsing and escaping rules, content-length bodies, heart-beat EOLs, heart-beat negotiation, allowed and rejected destinations, numeric event-id ordering.
- Integration, `realtime.test.ts` (30): handshake path, sub-protocol and Origin; CONNECT without, with forged, expired and malformed tokens; frames before CONNECT; CONNECTED headers; session ends at token expiry; per-user session limit; heart-beats sent and silent clients closed (1001); cross-tenant and unknown-organization subscriptions rejected; 5 forbidden destinations; SEND, unknown commands and oversized frames rejected; membership revocation disconnects; REST change delivered to members only with Java payload shape; typed topic filtering; events from a separate worker process reach clients on two API nodes exactly once and in order; duplicate events dropped; out-of-order arrivals delivered with ids; malformed channel messages dropped; failed transaction publishes nothing; replay after reconnect on the other node (only the organization's missed events, then live); typed-topic replay; no duplicates when live events race a replay (30 events); RESYNC on reset and on trimmed gap; graceful API shutdown closes with 1001 and the restarted node replays the event published while it was down; `@stomp/stompjs` (the dashboard library) connects, receives, auto-reconnects after a connection drop and stays connected through heart-beats.
- Integration, `realtime-outages.test.ts` (2, dedicated killable redis-server): ALERT_FAILED on a failing webhook; with Redis killed, sessions stay open, REST reads and writes still work, publishing returns null, new clients can still connect and subscribe and get RESYNC "unavailable"; after Redis returns, clients get RESYNC "redis-reconnected", live delivery resumes, and an old cursor gets RESYNC instead of a wrong replay.
- Integration, `workflow-e2e.test.ts`: the unattended outage → incident → alert → recovery → verification → resolution workflow, now asserted through a STOMP client on the four typed topics (each event once, on the right topic, in order, with RECOVERY_UPDATED between start and completion).
- Frontend Vitest (5 new, 20 total): event cursor (duplicates, out-of-order, capacity), token-expiry check, and the provider with a controllable STOMP client: refresh before connect, subscription destination, invalidation on events, duplicate ignored, Reconnecting state, `x-last-event-id` on re-subscribe, replay without toasts, RESYNC re-reads, Polling after repeated failures.
- Playwright `e2e/realtime.spec.ts` against the real stack (Node API + Node worker + demo API + Vite, system Chrome): two browser sessions of one organization and one of another watch the monitors list; a new monitor, UP, DOWN and recovery appear live in both owner sessions without reload; the incident list shows the incident; the API process is restarted mid-test and the indicator goes from Live to not-Live and back to Live; the other organization sees nothing. Passed twice (37 s each).

**Test execution results**
- Backend full suite: 367/367 passed against local PostgreSQL 16 + Redis 7 (35 files, 140 s) and 367/367 against Testcontainers (151 s). The two realtime files were re-run 3 more times: 32/32 each time.
- Frontend: 20/20 Vitest, `tsc -b` clean, production build succeeds.
- Playwright realtime spec: 1/1 passed, twice. The full outage Playwright spec is Phase 8.

**Differences from the Java implementation**
- Additive: typed sub-topics, event ids, `x-last-event-id` replay, `RESYNC`, `ALERT_FAILED`, `RECOVERY_UPDATED`, session end at token expiry, periodic membership re-check, session and subscription limits. Clients that ignore these (as the old dashboard did) keep working unchanged.
- Java used Spring's in-memory simple broker per node with the same Redis channel; it had no replay, so a reconnecting client silently missed events until its next poll.
- SockJS was not used by the Java app either; plain WebSocket only.

**Known limitations**
- Events published while Redis is completely down are not recorded anywhere; clients recover through RESYNC (REST re-read), not replay.
- Replay is bounded (≈10,000 events across all organizations, at most 500 per client request); beyond that the client resynchronizes.
- The relay's de-duplication window is the last 10,000 event ids per node.
- Docker images for Node and Nginx are still rate-limited from this sandbox (relevant in Phase 10).

### Phase 8: full frontend integration and end-to-end scenarios (done)

**Audit result.** Every one of the 84 backend operations has a frontend client call. Three were unused (`authApi.me`, `orgApi.get`, `orgApi.acceptInvitation`). The audit found these real gaps, now fixed: an existing user had no way to accept a team invitation; login ignored the page the user was sent from; alert delivery history had no channel filter and no way to read the full failure; analytics and activity pages did not refresh on live events; a 404/403 was shown as a generic retryable error; the Settings tabs overflowed on phones; times had no year or time zone context. No placeholder buttons, dummy data or mock responses remain (grep for TODO/FIXME/"coming soon" is empty).

**Frontend features completed or changed**
- Invitations: `/invite?token=…` (signed-in) page "Join organization" accepts through `POST /api/organizations/invitations/accept`, reloads organizations and switches to the new one. The register page links existing users to sign in and return to the invitation. `/onboarding` and `/invite` are exempt from the no-organization redirect.
- Login and guest pages return to the original page (`returnPath`), accepting same-app paths only (`//host`, `/\host`, absolute URLs and non-strings fall back to `/`).
- Alert channels: delivery history filter by channel (backend `channelId` parameter), "Delivery details" dialog (channel, event, status, attempts X of Y, created, sent, next attempt, full last error) with "Retry now", and "next retry" shown on FAILED rows.
- Real time: live events now also invalidate analytics and activity-log queries, and incident events refresh monitors. Invalidations are batched in a 300 ms window (`InvalidationBatcher`) so an event burst or a RESYNC causes one refetch per query, not dozens.
- States: `ErrorState` shows "Not found" or "Access denied" without a Retry button for 404/403, and "Could not load data" with Retry otherwise.
- Times: one `<When>` component renders every timestamp as `<time dateTime>` with the full date, time and zone on hover; dates outside the current year show the year; maintenance-window and settings pages state the viewer's time zone (times are entered and shown in the browser's zone and sent as ISO-8601 UTC, as before).
- Accessibility: form fields link hints and errors with `aria-describedby` and set `aria-invalid`; per-channel test buttons have unique accessible names; scrollable tab lists.
- Responsive: verified no horizontal overflow on 11 pages at 1440, 820 and 390 px; mobile navigation menu opens and navigates.

**Backend and production-readiness fixes found by the review**
- Production start refuses default `JWT_SECRET`, `ENCRYPTION_KEY` or `OPS_PASSWORD`, and `ENCRYPTION_KEY` must decode to 32 bytes (Java accepted the dev defaults in production).
- WebSocket handshakes are rate limited per client IP (`RATE_LIMIT_WS_CONNECT`, default 60/min, 429 response; IP taken from `X-Forwarded-For` only through the configured trusted proxies; fails open if Redis is down, like the REST limiter). Java had no handshake limit.
- New migration `1_notification_claim_index`: partial index `ix_notification_claim` for the notification dispatcher's claim query, which did a sequential scan of `notification_events` (same in Java). EXPLAIN tests confirm the plan uses it; the other hot queries (scheduler claim, incident lists, check history, analytics rollups, audit log) were checked with EXPLAIN and already use indexes.
- Reviewed with no change needed: Zod env validation, auth/RBAC on every route (Phase 4 tests), Zod request validation, consistent error bodies, pino redaction of authorization/cookie/secret fields, REST rate limiting, worker graceful shutdown and restart (exercised again in scenario E).
- Docker and deployment configuration: reviewed but still not runnable here (images blocked); left for Phase 10.

**End-to-end scenarios (Playwright, system Chrome, real Node API + separate Node worker + demo API + SMTP sink + Vite, `infra/dev/e2e-stack.sh`)**
- A, monitor lifecycle (`outage-recovery.spec.ts`): register, create organization, create monitor in the UI, checks run, demo API set down, DOWN and incident appear live, recovery webhook runs, API restored, incident resolved, history and analytics show it.
- B, alerts (`scenario-b-alerts.spec.ts`): email (real SMTP to the sink), Slack and webhook channels created in the UI; alert rule by severity; test notifications; an incident dispatches to all three; email arrives at the sink; webhook delivered and signed; Slack (unreachable here) fails, retries with backoff and then shows "Circuit open", visible in the delivery details dialog; manual retry; cooldown suppresses a second alert for the same monitor.
- C, recovery approval (`scenario-c-recovery-approval.spec.ts`): policy requiring approval; incident triggers a PENDING_APPROVAL execution; reject one in the UI and nothing runs; approve the next, webhook runs exactly once, verification checks run, and the incident resolves only after verification passes (asserted on the timeline order).
- D, multi-organization isolation (`scenario-d-isolation.spec.ts`): two organizations; every REST resource of org A (monitors, checks, incidents, policies, executions, channels, deliveries, status pages, maintenance, audit, analytics) returns 404 or is absent for org B; org B's browser cannot subscribe to org A's STOMP topics (ERROR) and receives none of its events; navigating to org A's monitor and incident URLs shows "Not found".
- E, real-time resilience (`scenario-e-realtime-resilience.spec.ts`, 2 tests): two sessions; worker restart, API restart and Redis stop/start mid-test; both sessions return to Live, reconcile, and show changes made during the outage without a manual reload. PostgreSQL stopped: health reports DOWN and the UI shows errors, then everything recovers after PostgreSQL returns.
- F, account and configuration (`scenario-f-account-config.spec.ts`): monitor form validation, create, edit, duplicate, delete with cancel and confirm; maintenance window suppresses incidents; team invitation accepted by an existing account; profile update; password change and re-login.
- Real-time multi-session (`realtime.spec.ts`, Phase 7) and responsive (`responsive.spec.ts`, 3 viewports).

**Test execution results (all actually run)**
- Backend: 371/371 against local PostgreSQL 16 + Redis 7 (35 files, 129 s) and 371/371 against Testcontainers (146 s). New: production-secret checks (2), WebSocket handshake rate limit (1), dispatcher index EXPLAIN (1).
- Frontend: 24/24 Vitest (new: invalidation batcher, `returnPath` ×3), `tsc -b` clean, production build succeeds.
- Playwright: 11/11 passed in one run on a fresh stack (5.9 min): A, realtime multi-session, responsive ×3, B, C, D, E ×2, F. After that run only `returnPath` was tightened (backslash case) and is covered by the unit tests.

**Differences from Java (all additive)**
- Index migration `1_notification_claim_index`; production secret check; WebSocket handshake rate limit; invitation acceptance UI; login return path; delivery details dialog and channel filter. API routes and payloads are unchanged.

**Files**
- Frontend new: `src/components/common/When.tsx`, `src/test/navigation.test.ts`, `e2e/support.ts`, `e2e/scenario-b-alerts.spec.ts`, `e2e/scenario-c-recovery-approval.spec.ts`, `e2e/scenario-d-isolation.spec.ts`, `e2e/scenario-e-realtime-resilience.spec.ts`, `e2e/scenario-f-account-config.spec.ts`, `e2e/responsive.spec.ts`.
- Frontend changed: `src/app/routes.tsx`, `src/pages/AuthPages.tsx`, `AlertChannelsPage.tsx`, `ActivityPage.tsx`, `IncidentsPage.tsx`, `MaintenancePage.tsx`, `MonitorDetailPage.tsx`, `MonitorsPage.tsx`, `OverviewPage.tsx`, `RecoveryPage.tsx`, `SettingsPage.tsx`, `StatusPagesPage.tsx`, `TeamPage.tsx`, `src/components/common/states.tsx`, `src/components/layout/AppShell.tsx`, `src/components/recovery/RecoveryExecutionCard.tsx`, `src/components/ui/input.tsx`, `src/components/ui/tabs.tsx`, `src/contexts/RealtimeContext.tsx`, `src/realtime/eventStream.ts`, `src/utils/format.ts`, `src/test/realtime.test.tsx`, `e2e/outage-recovery.spec.ts`, `playwright.config.ts`.
- Backend new: `prisma/migrations/1_notification_claim_index/migration.sql`. Changed: `src/config/env.ts`, `src/main.ts`, `src/realtime/stompBroker.ts`, `src/realtime/realtimeModule.ts`, `test/support/catalog.ts`, `test/support/realtime.ts`, `test/unit/config.test.ts`, `test/integration/schema.test.ts`, `test/integration/migrations.test.ts`, `test/integration/realtime.test.ts`.
- Infra new: `infra/dev/e2e-stack.sh` (start/stop/restart and outage commands for the local E2E stack), `infra/dev/smtp-sink.mjs` (SMTP sink with an HTTP inbox). Changed: `infra/demo-api/server.js` (per-tag recovery counters).

**Remaining limitations**
- Slack delivery is only verified on its failure, retry and circuit-breaker path (no Slack workspace reachable). Email is verified against a local SMTP sink, not a real provider.
- Test notifications that fail are retried by the dispatcher like any other delivery (same as Java).
- `docker compose up` is still unverified (Node and Nginx images blocked); Phase 10.
- No performance benchmarks yet; Phase 9 will measure them.

### Phase 9: security audit, performance benchmarks and hardening (done)

Raw results for every benchmark and drill below are committed in `docs/phase9-results/`. The tools that produced them are in `tools/bench/` and `tools/security/`, so every number can be re-measured.

#### 9.0 Baseline (before any Phase 9 change)
Backend 371/371 (local PostgreSQL 16 and Redis 7, 126.7 s), `tsc` clean; frontend 24/24 and production build OK; Playwright 11/11 (5.6 min, including the login redirect hardening from the end of Phase 8); PostgreSQL, Redis, API and worker health all UP.

#### 9.1 Security audit findings

Method: code review of every module, `npm audit` on both packages, a 48-check live probe (`tools/security/probe.mjs`) against a running stack in development mode (dev tokens on, so invitations and RBAC across roles can be exercised) and in production mode, and a scan of all API and worker logs from the end-to-end runs for tokens, passwords, secrets and email addresses.

| # | Severity | Component | Finding and reproduction | Status |
|---|---|---|---|---|
| S1 | High | Frontend dependencies | `npm audit`: react-router 6.30 (open redirect, ReDoS), zod 3 advisory; 9 advisories in total | Fixed: react-router-dom 7.18.8, zod 4.6.7, @hookform/resolvers 5.9.2; `npm audit` now 0 |
| S2 | Critical (dev only) | Frontend toolchain | vitest 2 / tinypool / esbuild / vite 5 advisories (dev server and test runner only, never shipped) | Fixed: vite 8.4.4, vitest 5.1.2, @vitejs/plugin-react 6.3.1 |
| S3 | High | Config | `EXPOSE_DEV_TOKENS=true` was accepted with `NODE_ENV=production`, which returns password-reset and verification tokens in API responses. Repro: start with both set, call `POST /api/auth/forgot-password` | Fixed: production start fails with "EXPOSE_DEV_TOKENS must not be enabled in production" (unit test) |
| S4 | High | Auth (availability) | Password hashing used pure-JS `bcryptjs` on the event loop. Repro: 50 concurrent sign-ins gave login p95 21.9 s, `GET /api/auth/me` p95 2.7 s and 2.4% errors for everyone (`auth-load.md`) | Fixed: native `bcrypt` (same `$2a$`/`$2b$` hashes, Java hashes still verify) on the libuv pool, with a concurrency cap so DNS and DB connects are not starved. 50 users: auth.me p95 5 ms, 0 errors (`auth-load-after.md`) |
| S5 | Medium | Auth | Access tokens stayed valid up to 15 min after logout, password change, password reset or refresh-token reuse (Java had the same gap). Probe repro: change password, reuse the old access token, got 200 | Fixed: per-user "revoked before" marker in Redis (`sessionRevocations.ts`), checked on REST and STOMP CONNECT; open WebSocket sessions are closed with "Session revoked". Fails open if Redis is down (the token still expires in 15 min). 10 integration tests |
| S6 | Medium | Auth | No per-account brute-force limit, only per-IP limits | Fixed: `LOGIN_MAX_FAILURES` (10) failures per email in `LOGIN_LOCKOUT_SECONDS` (900) returns 429; unknown and known emails behave the same (no account enumeration); success clears the counter |
| S7 | Medium | Error handling | A PostgreSQL outage or pool timeout returned 500 "Unhandled error" (15 such log entries during the Phase 8 outage drill) | Fixed: mapped to 503 `SERVICE_UNAVAILABLE` with `Retry-After: 5`, no internal details (unit test) |
| S8 | Low | Rate limiter | The per-user rate-limit key contained the user's email, so emails appeared in Redis | Fixed: keyed by user id |
| S9 | Low | Rate limiter | REST, WebSocket and login limits fail open while Redis is down (Java did the same) | Documented: deliberate, so a Redis outage does not lock everyone out |
| S10 | Low | Dependencies | Backend: nodemailer and ws patch releases; unused `p-limit` | Fixed: nodemailer 10.6.8, ws 8.23.4, `p-limit` removed; backend `npm audit` 0 |

Checked with no issue found: JWT signature, algorithm pinning, `iat`/`exp` required; refresh rotation and reuse detection; organization scoping on every query (cross-organization read, update and delete probes on monitors, incidents, channels and the organization itself); role checks (VIEWER/MEMBER/ADMIN probes); invitation token single use, email-bound and expiring; mass assignment (Zod strict DTOs drop `organizationId`, `role`, `status` overrides); SQL injection (all raw SQL uses Prisma tagged templates; probe payloads in filters and search return normal results); CORS allowlist; Helmet headers; error bodies never contain stack traces; STOMP: cross-organization SUBSCRIBE rejected, SEND rejected, frame size limit, connection and subscription caps, expired token closes the session; secrets encrypted at rest and never returned; logs from all end-to-end runs contained no tokens, passwords, secrets or email addresses. No file upload exists.

Live probe results: development mode 48 checks, 1 FAIL before the fixes (S5), 0 FAIL after (46 PASS, 2 INFO); production mode 0 FAIL (invitation and multi-role checks are skipped there because tokens are not exposed).

#### 9.2 Benchmark environment and method
- One machine runs everything: 4 vCPU Intel Xeon @ 2.30 GHz, 16 GB RAM, Node 22.23.5, PostgreSQL 16.15 with default settings (shared_buffers 128 MB, max_connections 100), Redis 7, k6 1.4.2. The load generator shares the CPUs with the system under test, so absolute numbers are lower than on separate hosts.
- Stack (`tools/bench/bench-stack.sh`): `NODE_ENV=production`, separate API and worker processes, rate limits raised so the limiter does not shape the result, `UV_THREADPOOL_SIZE=8`.
- Data (`tools/bench/seed.mjs`): 1 organization, 50 monitors, 504,000 check rows, 36,000 hourly rollups, 500 incidents, 5,000 alert deliveries, 60 sign-in users.
- API mix (`api-load.js`): health, monitor list/get/create/delete, incident list/get/comment, alert history, the four analytics endpoints; 60 s per level, CPU and memory sampled every second (`sample.mjs`).

#### 9.3 API results (60 s per level, error rate 0% in every run)

Before the fix, PostgreSQL used about 2.5 cores and three raw-check aggregation queries (analytics overview/uptime, 32 ms each) took about 90% of database time. A covering index only reduced them from 22 to 19 ms and 23 to 15 ms, so it was not kept. Instead, analytics summaries and series for named ranges (1h, 24h, 7d, 30d) are cached in Redis for `ANALYTICS_CACHE_SECONDS` (15 s), per organization; open-incident counts and custom ranges are always live, and a Redis failure falls back to the database.

| Users | Before: req/s, p50 / p95 / p99 | After (one API node) | After (two API nodes) |
|---:|---|---|---|
| 10 | 389, 21 / 58 / 75 ms | 709, 13 / 24 / 30 ms | |
| 50 | 418, 111 / 205 / 250 ms | 797, 57 / 100 / 112 ms | |
| 100 | 405, 218 / 464 / 588 ms | 793, 105 / 245 / 260 ms | 1,215 req/s, p95 147 ms |
| 250 | 373, 552 / 1,526 / 1,896 ms | 790, p95 690 / p99 746 ms | 1,120 req/s, p95 464 ms |

After the fix one API process is CPU-bound at about 1.1 to 1.2 cores (Node is single-threaded), PostgreSQL uses about 0.6 cores and Redis about 5%; API memory stays around 380 to 460 MB RSS. Throughput beyond about 800 req/s per process needs more API processes, which the two-node run confirms. Per-endpoint tables are in `api-load-results*.md` and `api-load-2nodes.md`.

Sign-in (`auth-load.js`, 30 s, one account per user): before, 10 users gave 3.7 logins/s with login p95 3.5 s; after, about 14 logins/s with login p95 803 ms and 0 errors. At 50 users logins queue (p95 3.57 s) because bcrypt cost 12 is deliberately expensive, but other requests are unaffected (auth.me p95 5 ms).

#### 9.4 WebSocket results (two API nodes, `ws-bench.mjs`)

| Clients | Connect p95 | Subscribe p95 | REST change to all clients p95 | Delivered | Fan-out |
|---:|---:|---:|---:|---|---|
| 1,000 | 36.8 ms | 8.9 ms | 24.7 ms | 500k of 500k | about 146k msgs/s |
| 2,000 | 45.6 ms | 13.7 ms | 41.4 ms | 1M of 1M | about 128k msgs/s (burst latency about 1.7 s, limited by the single bench client process) |

Stopping one node: its 500 clients (1,000-client run) reconnected to the other node in 233 ms, and 1,000 clients (2,000-client run) in 490 ms, with 100% of missed events replayed and 0 duplicates. Graceful shutdown of a node holding 500 to 1,000 sessions took 3.4 to 4.3 s.

#### 9.5 Worker results (`worker-bench.mjs`, one worker, 10 s interval monitors)
- 600 monitors: 60 checks/s kept up, schedule drift p95 0.17 s. 1,200 monitors: 119 checks/s, drift p95 0.27 s.
- 2,400 monitors (240 checks/s demanded): saturated at 193 checks/s, drift about 2.4 s. The limit is `MAX_CONCURRENT_CHECKS=32`; add workers or raise it.
- Outage of 200 monitors at once: all 200 incidents open within 3.3 to 4.3 s, 0 duplicates.
  - Alerts: all SENT in 16.7 s before the fix, 5.4 to 6.3 s after (queue delay p95 13.2 s down to about 2.0 s). Fix: the dispatcher drains full batches without sleeping.
  - Recovery: 100 s to process 200 executions before the fix (102 s even with capacity 16), 6.9 s after with capacity 4. Fix: when the runner is saturated, a finished step wakes the claim loop immediately instead of waiting for the next 1 s poll. Capacity is now configurable (`RECOVERY_MAX_CONCURRENT`, default 4).
  - All executions ended ESCALATED (the target stayed down, as intended), with no duplicate executions.

#### 9.6 Database and Redis review
- `pg_stat_statements` and wait-event sampling at 100 users: no lock waits; about 1.6 connections "idle in transaction" on average; after the fixes the most expensive statement averages 0.56 ms (`pg-waits.txt`).
- No new index was added in Phase 9: the one candidate was measured and rejected (above). The Phase 8 `ix_notification_claim` index remains.
- Connection pool: the API now builds an explicit `pg.Pool` (size from `DB_POOL_SIZE`, 5 s connect timeout, idle-client errors handled) and exports `sentinel_db_pool_connections{state=total|idle|waiting}`.
- Redis: 8.5 MB used; the event stream holds 10k entries (3.6 MB); dedup, lock, cache and rate-limit keys all carry TTLs; `noeviction` policy is correct because locks must not be evicted silently.

#### 9.7 Reliability drills (`chaos.mjs`, 600 monitors, worker and API running)
All drills ended with 0 duplicate check executions, 0 duplicate incidents and 0 false incidents.

| Drill | Observed |
|---|---|
| Redis stopped 20 s | API and worker readiness stayed UP; checks paused, then caught up; no job lost |
| Worker SIGKILL then restart | about 12 s gap in checks, then normal; leases expired and jobs were re-run idempotently |
| PostgreSQL stopped | API readiness 503 DOWN, requests 503 (S7); worker UP again 5 s after PostgreSQL returned |
| 75 connections held open (exhaustion) | 40/40 API reads still 200 (the pool already held its connections); readiness 200 afterwards |
| API SIGKILL then restart | connection resets during the outage, ready again 0.6 s after restart; WebSocket clients reconnected and replayed |
| Alert provider failing | retries with backoff, circuit opens, incidents unaffected (Phase 6 and 8 tests, re-run) |
| 200 simultaneous incidents | see 9.5, no duplicates |

Finding (Low, documented, not changed): after an outage, overdue monitors are all due at once, so checks bunch into one 5 s window every 10 s until the phases spread out again. Java behaves the same. A phase-preserving catch-up was tried in `claimDueMonitors` but changed Java's scheduling semantics and broke 7 engine tests, so it was reverted; it is a recommended follow-up.

#### 9.8 Code quality and observability
- TypeScript `strict` plus `noUncheckedIndexedAccess`; no real `any` in source; `madge` finds no circular dependencies; `depcheck`: only `p-limit` was unused (removed), the other hits are false positives (Prisma client, pino-pretty, testcontainers).
- Major dependency upgrades were limited to the frontend packages with advisories (S1, S2) and were checked with the full frontend and browser suites.
- Observability: pino JSON logs with correlation ids and redaction; `/actuator/health` (liveness) and readiness with database and Redis checks; Prometheus metrics now also include pool usage and alert/recovery backlog (`sentinel_backlog_due{queue}`), alongside the existing check, queue, worker and WebSocket metrics. A metrics test covers the new gauges.

#### 9.9 Files
- New: `src/security/sessionRevocations.ts`, `src/security/loginThrottle.ts`, `src/analytics/cachedQueries.ts`; tests `test/integration/session-security.test.ts` (10), `test/integration/analytics-cache.test.ts` (4); `tools/security/probe.mjs`; `tools/bench/*` (stack, target, seed, k6 scripts, sampler, summarizer, ws, worker and chaos drivers); `docs/phase9-results/*`.
- Changed (backend): `auth/authService.ts`, `auth/passwords.ts`, `security/jwt.ts`, `security/authenticate.ts`, `security/rateLimiter.ts`, `config/env.ts`, `config/prisma.ts`, `bootstrap/context.ts`, `bootstrap/modules.ts`, `common/timeRange.ts`, `http/errorHandler.ts`, `notification/notificationEngine.ts`, `recovery/recoveryRunner.ts`, `realtime/stompBroker.ts`, `realtime/realtimeModule.ts`, `ops/metrics.ts`, `package.json`; tests `alerts`, `foundation`, `config`, `http`, `support/app.ts`.
- Changed (frontend): `package.json` and lock, `vite.config.ts` (Vite 8 chunking), `MonitorForm.tsx`, `AlertChannelsPage.tsx`, `RecoveryPage.tsx` (zod 4 form typing). No visual or behaviour change.
- New environment variables: `LOGIN_MAX_FAILURES`, `LOGIN_LOCKOUT_SECONDS`, `ANALYTICS_CACHE_SECONDS`, `RECOVERY_MAX_CONCURRENT`.

#### 9.10 Test results after all Phase 9 changes
All run after the last code change, on this machine:
- Backend `tsc --noEmit` clean; 389/389 tests against local PostgreSQL and Redis (131.9 s); 389/389 against throwaway Testcontainers (139.5 s). 18 tests are new in Phase 9 (371 before).
- Frontend: 24/24 Vitest tests, `tsc -b` clean, production build OK with Vite 8.
- Browser (Playwright, real Node API, separate worker, demo API, SMTP sink): 11/11 passed in 5.8 min, including the outage-recovery, approval, isolation and real-time resilience scenarios. A first attempt of this run failed because a stale Vite 5 dev server from the baseline run still held port 5173; after stopping it the suite passed on the upgraded stack.
- Live security probe (development mode): 46 PASS, 0 FAIL, 2 INFO (`docs/phase9-results/security-probe-dev.txt`). API and worker logs from the browser run: 0 tokens, passwords, secrets or email addresses, 0 error-level entries.
- `npm audit`: 0 vulnerabilities in both packages.
- Coverage percentages were not measured (no coverage tool is configured); coverage is described by the test lists in each phase.

#### 9.11 Tested, partially tested, untested
- Tested: everything in 9.1 to 9.7, the full backend suite on local services and Testcontainers, frontend unit tests, production build, browser suite, live security probe.
- Partially tested: email (local SMTP sink only, no real provider); Slack (failure and retry path only, no workspace); the multi-node numbers come from two API processes on one machine, not separate hosts.
- Untested: Docker Compose and Nginx (images still blocked here, Phase 10); behaviour on PostgreSQL with tuned settings or on managed services; TLS to PostgreSQL and Redis (supported through the connection URLs, not exercised).

#### 9.12 Remaining risks and production readiness
- Remaining risks: rate limits and session revocation fail open during a Redis outage (by design); a crashed recovery step is re-claimed only after its 600 s lease (same as Java); post-outage check bunching (9.7); one API process tops out near 800 req/s on this hardware, so production should run at least two API processes behind Nginx.
- Assessment: the application is functionally complete and passes its security, load and failure tests on this machine. It is ready for a staging deployment once Phase 10 verifies the Docker images and Compose stack. For production, run two or more API processes, set `UV_THREADPOOL_SIZE=8`, set real secrets (the app refuses the defaults), and enable TLS on database and Redis connections.

### Phase 10: Docker deployment, integrations and final verification (done)

**Layout change.** After the Node.js edition was verified, the Java/Spring Boot backend was removed and the Node.js
backend moved from `sentinelops-backend-node/` to `sentinelops-backend/` (earlier sections use the old path). The Java
source remains in git history (commit `a1f90e1` and before). No Java, Maven or Spring dependency is left in the
repository, Compose files, environment files or documentation, apart from this plan's history.

#### 10.1 Docker and infrastructure
- New `sentinelops-backend/Dockerfile` (node:22-alpine, multi-stage, `npm ci`, `prisma generate` + `tsc`, dev
  dependencies pruned, non-root `node` user, `NODE_ENV=production`, `UV_THREADPOOL_SIZE=8`, liveness HEALTHCHECK).
  Native modules verified inside the image: musl build of bcrypt and the Prisma schema engine. Image 767 MB (it carries
  the Prisma CLI for migrations). An optional BuildKit secret `ca` is trusted during `npm ci` only, for builds behind a
  TLS-inspecting proxy; it never enters an image layer (checked with `docker history`).
- `docker-compose.yml` rewritten for Node: `postgres` (volume, healthcheck), `redis` (password, AOF, `noeviction`,
  volume, healthcheck), one-shot `migrate` (`node dist/db/migrate.js`), `backend` (role `api`) and `worker` (role
  `worker`) from one image, both with readiness healthchecks, `restart: unless-stopped` and a 40 s stop grace period
  for graceful shutdown, `frontend` (nginx). The API and worker start only after `migrate` exits 0. Postgres and Redis
  are on the internal network only; only the backend and workers have egress.
- `docker-compose.dev.yml`: demo API, Mailpit, host ports, `NODE_ENV=development` by default (overridable).
- `.env.example` and `.env.dev` updated (Node variable names, new Phase 9 settings, Spring settings removed).
- nginx (`sentinelops-frontend/nginx.conf`): two defects found during the drills and fixed:
  1. **Stale backend IP (High for availability).** nginx resolved `backend` once at start. After the worker and
     backend containers were restarted, the worker received the backend's old IP, so every `/api` request through
     nginx went to the worker and returned 404. Reproduced by recreating the backend while another container took its
     IP. Fix: upstream `zone` + `server backend:8080 resolve` with Docker's resolver (nginx >= 1.27.3; the image is
     1.27.5). Verified with the same reproduction: requests followed the new IP.
  2. **Duplicate security headers (Low).** nginx and the backend both sent `X-Content-Type-Options` etc. for API
     responses ("nosniff, nosniff"). Fix: `proxy_hide_header` for the four headers nginx sets.
- **Images.** Docker Hub was rate-limited earlier in the project. In this phase `node:22-alpine`, `nginx:1.27-alpine`
  and `axllent/mailpit` pulled successfully after a retry, so nothing remained blocked.

**Clean deployment from scratch** (`docker compose down -v`, then `up -d` with freshly generated secrets,
`NODE_ENV=production`, `EXPOSE_DEV_TOKENS=false`, plus the dev overlay for the demo API and Mailpit): migrate applied
both migrations on the empty database and exited 0, and all services were healthy and serving through nginx 15 s
after `up`. The development configuration (`.env.dev`) was also started from scratch and became healthy. Starting the
production configuration with development secrets was refused by the backend, as designed.

#### 10.2 Final end-to-end workflow on the deployment
`tools/deploy/verify-deployment.mjs`, everything through nginx on port 8088 (REST, STOMP over `/ws`, and a headless
Chrome for the UI). Result: **26/26 checks passed** on the clean deployment, and again 26/26 after the backup/restore
and crash drills (`docs/phase10-results/deploy-verify-*.txt`):
1. Login. 2. Create a monitor (worker checks it, UP). 3-4. Demo API set DOWN: MAJOR incident opened after 19 s.
5. E-mail delivered to Mailpit (subject "[SentinelOps] [MAJOR] … is down") and webhook SENT; the Slack channel
   (unreachable from this network) recorded FAILED with a scheduled retry. 6. The recovery waited in
   PENDING_APPROVAL with 0 webhook calls, then was approved. 7. The restart webhook ran exactly once. 8. Two
   verification checks passed. 9. The incident resolved only after verification (outcome RECOVERED), and a resolution
   e-mail followed. 10. The open browser page changed to DOWN and back to UP without a reload; the STOMP client
   received MONITOR_STATUS_CHANGED, INCIDENT_CREATED, ALERT_DELIVERED, ALERT_FAILED, RECOVERY_STARTED,
   INCIDENT_RESOLVED and RECOVERY_COMPLETED.
Isolation: a second organization got 404 for the first organization's incident, monitor and recovery approval, 403
when selecting it by header, an empty incident list, and its STOMP subscription to the first organization's topic was
rejected ("Not a member of this organization").

#### 10.3 E-mail and Slack
- No real SMTP credentials or Slack workspace were available, so **no delivery to a real provider was tested**.
- Verified on the deployment: SMTP configuration through environment variables; delivery to Mailpit (alert and
  resolution e-mails, formatted subject and body); with Mailpit stopped, the channel test reported
  `SMTP delivery failed: ETIMEDOUT` and the next test after restart reported SENT.
- Slack: non-Slack URLs rejected (400 "Slack webhook URL must start with https://hooks.slack.com/"); the stored URL
  is masked in API responses (`hooks.slack.com/…cret`); five failed deliveries opened the channel's circuit breaker
  (sixth and seventh attempts: "Circuit open for this channel; delivery deferred"); the breaker went HALF_OPEN after
  the open duration and re-opened on the failed trial; alert deliveries were retried until `attempts 5, exhausted`.
- Container logs from the whole run contained no webhook secrets, Slack URLs, passwords, access tokens or e-mail
  addresses (grep of all service logs).
- Remaining live test: set the SMTP_* variables and add a real Slack webhook, then press "Send test" on each channel.

#### 10.4 Backup, restore and recovery
- Backup: `pg_dump -Fc` from the postgres container (writers stopped for a consistent comparison): 95 KB in 0.4 s.
- Disaster restore: `docker compose down -v` (all volumes deleted), new postgres and redis, `pg_restore` (0.3 s), then
  `up`: migrate found the schema up to date, row counts of 12 tables and checksums of incidents, encrypted channel
  configurations and password hashes were **identical** before and after (`docs/phase10-results/backup-before.txt`,
  `restore-after.txt`). After restore an existing user signed in, saw the resolved incident, and a webhook channel
  test succeeded (encrypted secret still decrypts with the same `ENCRYPTION_KEY`).
- Drills on the running Compose stack (one active monitor, 10 s interval, so 4 checks per 20 s is normal):

| Drill | Result |
|---|---|
| `restart redis` | API ready within 1 s, checks continued (4 per 20 s), AOF enabled |
| worker crash (SIGKILL to its process) | restarted by Docker within 5 s, checks continued |
| backend crash (SIGKILL) | restarted and ready in about 2 s |
| `restart backend` (graceful) | 441 ms, "Graceful shutdown started/complete" logged |
| postgres stopped 15 s | readiness 503 during the outage; API ready about 2 s after postgres returned; worker healthy, checks continued |
| afterwards | 0 duplicate check executions, no monitor with more than one active incident |

Note: `docker kill` / `docker stop` count as a manual stop, so Docker does not restart that container; a real crash
(process killed) is restarted, as tested.

#### 10.5 Final regression
- Backend: `tsc --noEmit` clean; 389/389 tests against local PostgreSQL and Redis (129.8 s). The Testcontainers run
  was not repeated because no backend source changed in Phase 10 (only the folder name, Dockerfile and Compose).
- Frontend: 24/24 Vitest tests; `tsc -b` and production build OK.
- Browser: Playwright 11/11 passed (5.7 min) against the local multi-process stack (API, separate worker, demo API, SMTP sink).
- Security: live probe against the deployment through nginx 46 PASS, 0 FAIL (2 INFO)
  (`docs/phase10-results/security-probe-deployment.txt`). The first run reported 2 FAIL, both caused by the proxy:
  the duplicate header (fixed above) and `/actuator/prometheus` answering 200, which turned out to be the SPA's
  index.html because nginx does not proxy `/actuator` at all. The probe now treats "not exposed by the proxy" as a pass.
- Phase 9 benchmarks were not repeated: no application code changed.

#### 10.6 Files
- New: `sentinelops-backend/Dockerfile`, `sentinelops-backend/.dockerignore`, `tools/deploy/verify-deployment.mjs`,
  `docs/phase10-results/*`.
- Changed: `docker-compose.yml`, `docker-compose.dev.yml`, `.env.example`, `.env.dev`, `.gitignore`,
  `sentinelops-frontend/Dockerfile` (optional CA build secret), `sentinelops-frontend/nginx.conf`,
  `tools/security/probe.mjs`, `tools/bench/*.sh|mjs` and `infra/dev/e2e-stack.sh` (new backend path), `README.md`,
  `docs/ARCHITECTURE.md`.
- Removed: the Java backend (`sentinelops-backend/` with `pom.xml`, Java sources, Flyway migrations, Java tests);
  renamed `sentinelops-backend-node/` to `sentinelops-backend/`.

#### 10.7 Remaining limitations
- E-mail and Slack were not delivered to real providers (no credentials).
- All verification ran on one 4-vCPU machine; multi-host deployment, TLS termination and TLS to PostgreSQL/Redis
  were not exercised.
- Backend image size 767 MB.
- Carried over from Phase 9: rate limits and session revocation fail open during a Redis outage; recovery steps of a
  crashed worker are re-claimed after the 600 s lease; checks bunch together after a long outage.

#### 10.8 Deployment instructions (summary; full version in README.md)
1. `cp .env.example .env` and set real values for every secret (`openssl rand -base64 48` for `JWT_SECRET`,
   `openssl rand -base64 32` for `ENCRYPTION_KEY`), SMTP settings and `PUBLIC_BASE_URL`.
2. `docker compose up -d --build`; wait until `docker compose ps` shows all services healthy and `migrate` exited 0.
3. Put TLS in front of port 8088 (or the nginx container), register the first user, create monitors.
4. Back up with `pg_dump -Fc` on a schedule; keep `ENCRYPTION_KEY` with the backups (separately secured).
5. Scale workers with `--scale worker=N`; add API replicas behind the proxy for more than about 800 req/s.
