// Seeds the benchmark database with one organization's realistic history, through the API where an endpoint
// exists (user, organization, monitors, alert channel) and with SQL for history the API never writes directly
// (7 days of raw checks, 30 days of hourly rollups, resolved incidents, alert deliveries).
// Usage: node tools/bench/seed.mjs [apiBase] [monitors] ; writes /tmp/sentinelops-bench/seed.json
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = process.argv[2] ?? 'http://localhost:19080';
const MONITORS = Number(process.argv[3] ?? 50);
const DB = process.env.BENCH_DATABASE_URL ?? 'postgresql://sentinelops:sentinelops@localhost:5432/sentinelops_bench';
const EMAIL = 'bench-admin@example.com';
const PASSWORD = 'BenchPassword123';

async function call(method, path, body, token, org) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(org ? { 'X-Organization-Id': org } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const psql = (sql) => execFileSync('psql', [DB, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' }).trim();

let r = await call('POST', '/api/auth/register', { email: EMAIL, password: PASSWORD, fullName: 'Bench Admin', organizationName: 'Bench Org' });
if (r.status === 409 || r.status === 400) r = await call('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD });
if (r.status >= 300) throw new Error(`auth failed ${r.status} ${JSON.stringify(r.json)}`);
const token = r.json.accessToken;
const org = (await call('GET', '/api/organizations', undefined, token)).json[0].id;

const existing = Number(psql(`SELECT count(*) FROM monitors WHERE organization_id = '${org}'`));
for (let i = existing; i < MONITORS; i++) {
  const m = await call('POST', '/api/monitors', {
    name: `bench-${String(i).padStart(3, '0')}`, url: 'http://localhost:19090/health', httpMethod: 'GET', checkIntervalSeconds: 60, timeoutMs: 5000,
    maxResponseTimeMs: 2000, retryCount: 0, retryDelayMs: 0, failureThreshold: 3, recoveryThreshold: 2, degradedThreshold: 3, active: false,
  }, token, org);
  if (m.status !== 201) throw new Error(`monitor ${m.status} ${JSON.stringify(m.json)}`);
}
const channels = (await call('GET', '/api/notifications/channels', undefined, token, org)).json;
if (!channels.some((c) => c.name === 'bench-webhook')) {
  const c = await call('POST', '/api/notifications/channels', { name: 'bench-webhook', type: 'WEBHOOK', config: { webhookUrl: 'http://localhost:19091/hook' }, minSeverity: 'INFO', notifyOnOpen: true, notifyOnResolve: true, notifyOnEscalation: true, monitorIds: [], cooldownSeconds: 0, enabled: true }, token, org);
  if (c.status !== 201) throw new Error(`channel ${c.status} ${JSON.stringify(c.json)}`);
}

if (Number(psql(`SELECT count(*) FROM monitor_checks WHERE organization_id = '${org}'`)) === 0) {
  console.time('history');
  psql(`
    INSERT INTO monitor_checks (execution_id, monitor_id, organization_id, started_at, completed_at, duration_ms, response_time_ms, http_status, response_size, result, failure_type, error_message, worker_id, region, retry_count, check_kind)
    SELECT 'seed:' || m.id || ':' || g, m.id, m.organization_id, t, t + make_interval(secs => rt / 1000.0), rt, rt,
           CASE WHEN fail THEN 503 ELSE 200 END, 15,
           CASE WHEN fail THEN 'FAILURE' WHEN rt > 2000 THEN 'DEGRADED' ELSE 'SUCCESS' END,
           CASE WHEN fail THEN 'HTTP_5XX' END, CASE WHEN fail THEN 'HTTP 503' END, 'seed-worker', 'default', 0, 'SCHEDULED'
    FROM monitors m
    CROSS JOIN LATERAL generate_series(1, 7 * 1440) g
    CROSS JOIN LATERAL (SELECT now() - make_interval(mins => g) AS t, (random() < 0.02) AS fail, (40 + floor(random() * 200) + CASE WHEN random() < 0.01 THEN 2500 ELSE 0 END)::int AS rt) x
    WHERE m.organization_id = '${org}'`);
  psql(`
    INSERT INTO monitor_check_rollups (monitor_id, organization_id, bucket_start, total_checks, successful_checks, degraded_checks, failed_checks, avg_response_ms, p50_response_ms, p95_response_ms, p99_response_ms, max_response_ms)
    SELECT m.id, m.organization_id, date_trunc('hour', now()) - make_interval(hours => h), 60, 58, 1, 1, 140, 130, 230, 900, 2700
    FROM monitors m CROSS JOIN generate_series(1, 30 * 24) h WHERE m.organization_id = '${org}'
    ON CONFLICT DO NOTHING`);
  psql(`
    WITH ms AS (SELECT id, organization_id, row_number() OVER (ORDER BY name) - 1 AS i, count(*) OVER () AS n FROM monitors WHERE organization_id = '${org}')
    INSERT INTO incidents (id, organization_id, monitor_id, number, title, severity, status, kind, failure_type, root_cause_category, first_failure_at, first_detected_at, last_detected_at, resolved_at, failed_checks, recovery_outcome, created_at, updated_at)
    SELECT gen_random_uuid(), ms.organization_id, ms.id, g, 'Seeded outage #' || g, (ARRAY['WARNING','MAJOR','CRITICAL'])[1 + g % 3], 'RESOLVED', 'DOWN', 'HTTP_5XX', 'SERVER_ERROR',
           now() - make_interval(hours => g), now() - make_interval(hours => g) + interval '90 seconds', now() - make_interval(hours => g) + interval '10 minutes',
           now() - make_interval(hours => g) + interval '12 minutes', 6, 'SUCCEEDED', now() - make_interval(hours => g), now() - make_interval(hours => g)
    FROM generate_series(1, 500) g JOIN ms ON ms.i = g % ms.n`);
  psql(`UPDATE organizations SET incident_seq = 500 WHERE id = '${org}'`);
  psql(`
    INSERT INTO notification_events (id, organization_id, channel_id, incident_id, monitor_id, event_type, dedup_key, subject, body, severity, status, attempts, max_attempts, sent_at, created_at)
    SELECT gen_random_uuid(), i.organization_id, c.id, i.id, i.monitor_id, e.t, 'seed:' || i.id || ':' || e.t || ':' || k, 'Seeded alert', 'Seeded alert body', i.severity,
           CASE WHEN k = 5 THEN 'FAILED' ELSE 'SENT' END, 1, 5, i.first_detected_at, i.first_detected_at
    FROM incidents i JOIN notification_channels c ON c.organization_id = i.organization_id AND c.name = 'bench-webhook'
    CROSS JOIN (VALUES ('INCIDENT_OPENED'), ('INCIDENT_RESOLVED')) e(t) CROSS JOIN generate_series(1, 5) k
    WHERE i.organization_id = '${org}'`);
  psql('ANALYZE');
  console.timeEnd('history');
}
// Separate accounts for the sign-in benchmark (one per virtual user, as in real traffic).
const USERS = Number(process.env.BENCH_USERS ?? 60);
for (let i = 0; i < USERS; i++) {
  const reg = await call('POST', '/api/auth/register', { email: `bench-user-${i}@example.com`, password: PASSWORD, fullName: `Bench User ${i}`, organizationName: `Bench User Org ${i}` });
  if (reg.status !== 201 && reg.status !== 409 && reg.status !== 400) throw new Error(`user ${reg.status} ${JSON.stringify(reg.json)}`);
}
const counts = psql(`SELECT (SELECT count(*) FROM monitors) || ' monitors, ' || (SELECT count(*) FROM monitor_checks) || ' checks, ' || (SELECT count(*) FROM monitor_check_rollups) || ' rollups, ' || (SELECT count(*) FROM incidents) || ' incidents, ' || (SELECT count(*) FROM notification_events) || ' deliveries'`);
const monitorIds = psql(`SELECT string_agg(id::text, ',') FROM monitors WHERE organization_id = '${org}'`).split(',');
const incidentIds = psql(`SELECT string_agg(id::text, ',') FROM (SELECT id FROM incidents WHERE organization_id = '${org}' ORDER BY number LIMIT 100) x`).split(',');
mkdirSync('/tmp/sentinelops-bench', { recursive: true });
writeFileSync('/tmp/sentinelops-bench/seed.json', JSON.stringify({ email: EMAIL, password: PASSWORD, org, monitorIds, incidentIds, users: Array.from({ length: USERS }, (_, i) => `bench-user-${i}@example.com`) }));
console.log(counts);
