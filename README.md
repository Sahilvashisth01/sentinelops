# SentinelOps — API Reliability & Recovery Platform

SentinelOps continuously health-checks your HTTP APIs, classifies failures, opens and deduplicates incidents,
alerts your team, runs **safe, pre-approved recovery actions**, verifies recovery and resolves the incident —
with uptime, latency percentiles, MTTD and MTTR analytics and live dashboards.

![Overview](docs/screenshots/overview.png)

| Monitors | Monitor detail | Incidents |
|---|---|---|
| ![](docs/screenshots/monitors.png) | ![](docs/screenshots/monitor-detail.png) | ![](docs/screenshots/incidents.png) |
| **Recovery workflows** | **Public status page** | |
| ![](docs/screenshots/recovery.png) | ![](docs/screenshots/public-status.png) | |

- **Backend:** Node.js 22 + TypeScript modular monolith: Express 5, Prisma 7 (PostgreSQL 16, Prisma migrations), Zod validation, JWT + RBAC, Helmet, Axios (SSRF-guarded), p-retry, ioredis (Redis 7: locks, queues, rate limits, cache, Pub/Sub), STOMP over `ws`, pino, prom-client, Swagger/OpenAPI. The original Java/Spring Boot backend was migrated and removed; see [docs/MIGRATION_PLAN.md](docs/MIGRATION_PLAN.md).
- **Frontend:** React 18 + TypeScript + Vite, Tailwind with shadcn/ui-style components (Radix), TanStack Query, React Router, React Hook Form + Zod, Recharts, Lucide.
- **Infra:** Docker, Docker Compose (one backend image run as a one-shot `migrate` job plus `api` and `worker` containers), Nginx.

More detail:
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): diagrams, job pipeline, consistency guarantees, detection rules, recovery engine, analytics definitions, security model, ER diagram.
- [docs/API.md](docs/API.md) and [docs/openapi.json](docs/openapi.json): every endpoint. Live Swagger UI is at `/swagger-ui.html`.

---

## Features at a glance

| Area | What is implemented |
|---|---|
| Auth & tenancy | Registration, login, logout, JWT access tokens (15 min, in memory on the client) and rotating refresh tokens (HttpOnly cookie, reuse detection revokes the family). BCrypt hashing, password reset, email verification flow. Organizations with ADMIN, MEMBER and VIEWER roles, invitations. Every query is scoped by `organization_id` in the service and repository layers. |
| Monitors | CRUD, plus duplicate, pause/resume, bulk pause/resume and "test now". GET/HEAD by default; POST only when explicitly marked as a safe idempotent check. Auth types: none, bearer, basic, API key and custom headers. Secrets are AES-256-GCM encrypted and never returned. Checks expected status codes, body text, JSON path, latency threshold and retries, with a region label. |
| Monitoring engine | The scheduler claims due monitors with `FOR UPDATE SKIP LOCKED` under a Redis leader lock and enqueues them into a Redis reliable queue (BLMOVE into a per-worker processing list, with reaping of dead workers). Workers run non-blocking Reactor Netty checks with a global semaphore and per-host bulkheads. Results are idempotent: execution id = `monitorId:slot`, inserted with `ON CONFLICT DO NOTHING`. |
| Failure detection | Classifies HTTP_5XX, UNEXPECTED_STATUS, CONNECTION_REFUSED, CONNECTION_TIMEOUT, READ_TIMEOUT, DNS_FAILURE, TLS_ERROR, RESPONSE_VALIDATION, MALFORMED_RESPONSE, UNEXPECTED_BODY, HIGH_LATENCY, RESPONSE_TOO_LARGE and SSRF_BLOCKED. Uses consecutive failure, degraded and success thresholds, flapping detection and maintenance windows. A partial unique index guarantees one active incident per monitor. |
| Incidents | Automatic open and resolve. Acknowledge, investigate, assign, comment, resolve and close. Full timeline, plus search and filters (status, severity, monitor, date) and CSV export. |
| Recovery | Per-monitor policies built from allow-listed actions only: RETRY_HEALTH_CHECK, WEBHOOK (HMAC-signed, SSRF-guarded) and NOTIFY_TEAM, followed by verification checks. Supports exponential backoff with jitter, max attempts, cooldown, action timeout, optional manual approval and escalation (CRITICAL plus an escalation alert). Non-idempotent webhooks fire at most once per incident. No shell or scripts, ever. |
| Notifications | Email (SMTP), Slack incoming webhook, generic signed webhook and in-app. Alert rules by severity and monitor. Delivery uses an outbox with retries and backoff, dedup keys, cooldown windows, flapping suppression and circuit breakers per channel. Delivery history is kept. |
| Analytics | Totals, uptime %, error rate, avg/p50/p95/p99 latency, downtime, incident frequency, MTTD, MTTR and recovery success rate. Ranges: 1h, 24h, 7d, 30d or custom. SQL aggregation reads raw checks for ranges of 48h or less and hourly rollups beyond that. Retention job for raw checks. |
| Real time | STOMP over `/ws` with JWT on CONNECT and org membership checked on SUBSCRIBE (`/topic/org.{id}`). Events: MONITOR_STATUS_CHANGED, INCIDENT_CREATED/UPDATED/RESOLVED, RECOVERY_STARTED/COMPLETED, ALERT_DELIVERED and METRICS_UPDATED. The UI falls back to polling when the socket is down. |
| Status pages | Public `/status/{slug}` showing selected monitors, 90-day uptime bars, incidents and maintenance announcements. Exposes no URLs, config or secrets. |
| Self-observability | Actuator health (DB, Redis, worker heartbeat, queue), Prometheus metrics (`sentinelops.*`), JSON logs (`json` profile), and correlation IDs (`X-Request-Id`) in MDC. `/actuator/**` (except health) requires the ops basic-auth user. |
| Security | SSRF guard (see below), Redis rate limiting (auth, API, test-check), strict CORS, CSP and security headers, global error handler with no stack traces, audit log of all mutations, validation on every DTO. |

### SSRF protection (summary)

User-supplied monitor and webhook URLs go through `SsrfGuard` and a custom Netty `AddressResolverGroup`:

- Only http/https on allow-listed ports, with no userinfo.
- The hostname is resolved and **every** resolved address is checked against loopback, RFC1918, CGNAT, link-local (including 169.254.169.254), ULA, IPv4-mapped/NAT64, multicast, reserved and SentinelOps' own infrastructure names.
- The resolver that actually supplies the socket address applies the same checks. Validating a hostname and then connecting to a different IP (DNS rebinding) is impossible.
- Redirects are off by default. When enabled, each hop is revalidated (max 5).
- Responses are capped in size, sensitive headers are never logged, and error messages are sanitised.

Covered by `test/unit/ssrf.test.ts` (blocked and allowed address tables, rebinding) and the probe tests in `test/unit/probe.test.ts` (DNS rebinding, redirects to private targets, ports, size limits) against local mock servers.

---

## Quick start (Docker Compose)

Requirements: Docker 24+ with Compose v2.

```bash
# Development stack: app + Postgres + Redis + Mailpit + a controllable demo API
docker compose --env-file .env.dev -f docker-compose.yml -f docker-compose.dev.yml up --build
```

| URL | What |
|---|---|
| http://localhost:8088 | SentinelOps UI (Nginx serving the SPA and proxying `/api` and `/ws`) |
| http://localhost:8088/swagger-ui.html | Swagger UI |
| http://localhost:8025 | Mailpit (captured e-mails) |
| http://localhost:9090 | Demo API (the target to monitor) |

The stack runs `postgres`, `redis`, `migrate` (applies database migrations, then exits), `backend` (role `api`: REST, WebSocket, scheduler), `worker` (role `worker`, which you can scale with `--scale worker=3`) and `frontend` (Nginx). Postgres and Redis sit on an internal network. Only the backend and workers get egress.

**Production:**

```bash
cp .env.example .env        # fill in every secret (see comments in the file)
docker compose up -d --build
docker compose ps           # all services healthy, migrate "exited (0)"
```

Compose refuses to start if a required secret is missing, and the backend refuses to start in production with the
development defaults for `JWT_SECRET`, `ENCRYPTION_KEY` or `OPS_PASSWORD`, or with `EXPOSE_DEV_TOKENS=true`.
Scale workers with `docker compose up -d --scale worker=2`; see docs/MIGRATION_PLAN.md (Phase 9) for measured capacity.

Building behind a TLS-inspecting proxy: pass its CA as a build secret, which is used for `npm ci` only and never
stored in the image: `docker build --secret id=ca,src=/path/ca.pem ...`.

**Backup and restore** (PostgreSQL is the only state that must be backed up; Redis holds coordination data only):

```bash
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > sentinelops.dump
# restore into an empty database (e.g. after `docker compose down -v`):
docker compose up -d postgres redis
docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < sentinelops.dump
docker compose up -d        # migrate finds the schema up to date; the app resumes with all data
```
Restore with the same `ENCRYPTION_KEY`, otherwise stored monitor credentials and channel secrets cannot be decrypted.

**Verifying a deployment:** with the dev overlay running, `node tools/deploy/verify-deployment.mjs` runs the full
workflow through Nginx (login, monitor, outage, incident, e-mail and webhook alerts, approved recovery, verification,
resolution, live browser updates, organization isolation) and prints PASS/FAIL per step.

## Local development without Docker

Requirements: Node 22, PostgreSQL 14+, Redis 6.2+.

```bash
# 1. Database
createuser sentinelops -P            # password: sentinelops
createdb -O sentinelops sentinelops

# 2. Demo target API (port 9090)
PORT=9090 node infra/demo-api/server.js

# 3. Backend (port 8080): migrate, then start in role "all" (API + worker in one process).
#    Allow the local demo API through the SSRF guard:
cd sentinelops-backend
npm ci
npm run db:migrate
SSRF_ALLOWED_HOSTS=127.0.0.1,localhost SSRF_ALLOWED_PORTS=80,443,8080,8443,9090 \
EXPOSE_DEV_TOKENS=true npm run dev

# 4. Frontend (port 5173, proxies /api and /ws to :8080)
cd sentinelops-frontend
npm ci && npm run dev
```

Open http://localhost:5173. Default dev configuration: `DATABASE_URL=postgresql://sentinelops:sentinelops@localhost:5432/sentinelops`, Redis `localhost:6379`, role `all`, and a dev JWT and encryption key built in. **Override all of them in production** via the env vars listed in `.env.example`.

## Walkthrough

### 1. Register the first user
Open the UI, choose **Create account** and enter your name, e-mail, password (at least 10 characters with letters and digits) and organization name. You become ADMIN of that organization. Invite teammates under **Team**. With `EXPOSE_DEV_TOKENS=true`, invite, verification and reset tokens are also shown in the UI so you can test without SMTP.

### 2. Register a test API
Go to **Monitors**, then **New monitor**:
- URL: `http://demo-api:8080/health` in Docker, or `http://127.0.0.1:9090/health` locally.
- Method GET, expected status `200`, interval 30s, timeout 5000 ms.
- Failure threshold 3, recovery threshold 2.

Within one interval the monitor turns **UP**, and response times and checks appear on the monitor page.

### 3. Configure recovery and alerts (optional but recommended)
- **Alert Channels:** add a Webhook channel to `http://demo-api:8080/hooks/alerts` (or `http://127.0.0.1:9090/hooks/alerts`), then click **Test**.
- **Recovery Workflows:** create a policy for the monitor with:
  1. Action `RETRY_HEALTH_CHECK`.
  2. Action `WEBHOOK`, POST to `http://demo-api:8080/hooks/restart` (or `http://127.0.0.1:9090/hooks/restart`), marked idempotent if you want it retried.
  3. Verification with 3 checks.

  The demo API's `/hooks/restart` "restarts" the service: it sets itself back to `up` after 1.5 s.

### 4. Simulate an outage
```bash
# Docker: port 9090 is published by the dev overlay. Locally: same command.
curl -X POST http://localhost:9090/admin/mode \
  -H 'x-admin-token: demo-admin-token' -H 'content-type: application/json' \
  -d '{"mode":"down"}'
```
Modes: `up`, `down` (503), `error` (500), `timeout` (hangs), `slow` (degraded latency), `badbody` (200 with invalid body).
`GET /admin/state` shows the current mode and the request and recovery counters.

### 5. Watch automatic recovery
After 3 failing checks (about 90 s at a 30 s interval):
1. An incident opens. The dashboard updates live over WebSocket and the alert is delivered.
2. The recovery policy starts. The **Recovery Workflows** page shows each step: retry, then the webhook ("Webhook accepted", 202), then verification.
3. The demo API comes back up, verification passes and the incident is **RESOLVED**. A recovery notification is sent.
4. **Analytics** shows the downtime, MTTD and MTTR, and the incident history remains on **Incidents**.

If you skip the recovery policy, run `{"mode":"up"}` yourself. The incident resolves after the success threshold.

---

## Running the tests

### Backend
```bash
cd sentinelops-backend
npm run typecheck
npm test                     # unit tests (no infrastructure needed)
npm run test:all             # unit + integration; starts Postgres and Redis with Testcontainers (needs Docker)
```
Without Docker, point the integration tests at a local Postgres and Redis (a dedicated database; it is reset):
```bash
createdb -O sentinelops sentinelops_node_test
SENTINELOPS_TEST_DATABASE_URL=postgresql://sentinelops:sentinelops@localhost:5432/sentinelops_node_test \
SENTINELOPS_TEST_REDIS=localhost:6379 npm run test:all
```
The integration suites cover auth and session security, RBAC and tenant isolation, the schema and migrations,
monitoring engine and workers, detection and incidents, alerts, recovery, real-time STOMP (multi-process),
analytics, and the full outage-to-recovery workflow.

### Frontend
```bash
cd sentinelops-frontend
npm test                     # Vitest + React Testing Library
npm run build                # typecheck + production build
```

### End-to-end (Playwright)
`infra/dev/e2e-stack.sh start` runs the API, a separate worker, the demo API, an SMTP sink and Vite locally; then:
```bash
cd sentinelops-frontend
npx playwright install chromium          # or set PW_CHROME_PATH to an existing Chrome binary
E2E_BASE_URL=http://localhost:5173 E2E_API_URL=http://localhost:18080 E2E_TARGET_URL=http://localhost:18090 \
E2E_SMTP_SINK_URL=http://localhost:18026 E2E_STACK_CMD=$PWD/../infra/dev/e2e-stack.sh npm run e2e
```
11 scenarios: outage and automatic recovery, alerts (email/webhook/Slack failure and cooldown), approval-gated
recovery, organization isolation, real-time resilience (worker, API and Redis restarts; PostgreSQL outage), account
and configuration flows, and responsive layouts.

## Verification status (what was actually run)

Final results (December 2026, Linux, Node 22, PostgreSQL 16, Redis 7, Docker). Details per phase in
[docs/MIGRATION_PLAN.md](docs/MIGRATION_PLAN.md).

| Check | Result |
|---|---|
| Backend typecheck + 389 tests (local Postgres/Redis; also on Testcontainers in Phase 9) | passed |
| Frontend 24 Vitest tests + production build | passed |
| Playwright, 11 browser scenarios | passed |
| `docker compose up` from scratch (production mode) + `tools/deploy/verify-deployment.mjs` | 26/26 checks passed |
| Backup, wipe, restore and restart/crash drills on the Compose stack | passed |
| Live security probe against the deployment (through Nginx) | 46 PASS, 0 FAIL |
| Real SMTP provider and real Slack workspace | **not run**: no credentials (Mailpit, SMTP sink and failure paths only) |

## Configuration reference

All settings are environment variables, validated at startup (`sentinelops-backend/src/config/env.ts`, `.env.example`):

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `DB_POOL_SIZE` | PostgreSQL connection and pool size per process |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB` | Redis |
| `JWT_SECRET` | HMAC key for access tokens (at least 32 bytes) |
| `ENCRYPTION_KEY` | Base64 32-byte AES-256-GCM key for stored secrets |
| `SENTINELOPS_ROLE` | `all`, `api` or `worker` |
| `SENTINELOPS_REGION` | Region label recorded on checks |
| `MAX_CONCURRENT_CHECKS`, `RECOVERY_MAX_CONCURRENT` | Worker concurrency bounds |
| `SSRF_ALLOWED_PORTS`, `SSRF_ALLOWED_HOSTS`, `SSRF_BLOCKED_HOSTS` | SSRF policy |
| `SMTP_*`, `MAIL_FROM` | E-mail delivery |
| `OPS_USERNAME`, `OPS_PASSWORD` | Basic auth for `/actuator/**` |
| `LOGIN_MAX_FAILURES`, `LOGIN_LOCKOUT_SECONDS` | Per-account sign-in lockout |
| `ANALYTICS_CACHE_SECONDS` | Redis cache for analytics summaries (0 disables) |
| `TRUST_PROXY` | Which hops may set `X-Forwarded-For` |
| `EXPOSE_DEV_TOKENS` | Development only (refused in production): return reset and verify tokens in responses |
| `SWAGGER_ENABLED` | Toggle Swagger UI |
| `PUBLIC_BASE_URL`, `CORS_ALLOWED_ORIGINS` | Links in e-mails and status pages; allowed browser origins |
| `NODE_ENV` | `production` enables the strict secret checks |

Operational endpoints:
- `GET /actuator/health` (public, summary only).
- `/actuator/metrics`, `/actuator/prometheus` and `/actuator/circuitbreakers` (ops basic auth).

## Integrations that need credentials

- **E-mail:** set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_AUTH=true`, `SMTP_STARTTLS=true`
  (port 587) and `MAIL_FROM` for your provider. Verify with the channel's "Send test" button
  (`POST /api/notifications/channels/{id}/test`), which reports the real result.
- **Slack:** create an incoming webhook in your workspace and add it as a Slack channel (`https://hooks.slack.com/...`;
  other URLs are rejected). Use "Send test" to verify.

Both were verified against local stand-ins (Mailpit, SMTP sink) and their failure, retry and circuit-breaker paths,
but **not against a real provider or workspace**, because no credentials were available.

## Known limitations

- E-mail and Slack were not tested against real providers (see above).
- The backend image is about 770 MB because it carries the Prisma CLI for the `migrate` job.
- One region label per deployment. Multi-region means running workers per region with different `SENTINELOPS_REGION` values. There is no cross-region quorum.
- Percentiles over ranges longer than 48h are count-weighted averages of hourly rollup percentiles, so they are approximations. Ranges of 48h or less are exact.
- Delivery is at-least-once: a worker crash after the HTTP check but before persistence can re-run the check. The duplicate result is discarded by the execution id, but the target receives an extra request.
- Recovery actions are limited by design to the allow-list (health retry, signed webhook, notify). There are no shell, SSH or cloud-provider actions. Integrate those behind your own webhook.
- Email verification is recorded but not enforced for login.
- Status pages use the SentinelOps domain under `/status/{slug}`. Custom domains are not implemented.
- Light mode exists (Settings → Theme), but the dark theme is the polished one.

## Repository layout

```
sentinelops-backend/     Node.js + TypeScript backend: src/{config,security,auth,organization,monitor,monitoring,
                         scheduler,worker,incident,recovery,notification,analytics,statuspage,maintenance,audit,
                         realtime,resilience,coordination,ops,db,http,common,docs}, prisma/ (schema + migrations),
                         test/{unit,integration}, Dockerfile
sentinelops-frontend/    React app (app, components/{ui,layout,dashboard,monitors,incidents,recovery,analytics},
                         pages, hooks, api, types, schemas, contexts, utils), Vitest + Playwright tests, Nginx config
infra/demo-api/          Controllable target API for demos and E2E
infra/dev/                Local E2E stack script and SMTP sink
tools/                   Security probe, benchmarks (k6, WebSocket, worker, chaos), deployment verification
docs/                    Architecture, API reference, OpenAPI spec, migration plan and results, screenshots
docker-compose.yml       Production-style stack;  docker-compose.dev.yml: dev overlay
```
