// Worker benchmark on the bench stack (API node 1 + one worker). Two parts:
//  A) scheduled health-check throughput and scheduling lag for M monitors at a 10 s interval (all healthy);
//  B) an outage burst: B monitors fail at once -> incidents, alert deliveries (webhook) and recovery executions
//     (webhook action + verification), measuring how fast each stage drains and that nothing is duplicated.
// Usage: node tools/bench/worker-bench.mjs [M=600] [B=200] [seconds=60]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const M = Number(process.argv[2] ?? 600);
const B = Number(process.argv[3] ?? 200);
const SECONDS = Number(process.argv[4] ?? 60);
const DB = process.env.BENCH_DATABASE_URL ?? 'postgresql://sentinelops:sentinelops@localhost:5432/sentinelops_bench';
const seed = JSON.parse(readFileSync('/tmp/sentinelops-bench/seed.json', 'utf8'));
const API = 'http://localhost:19080';
const STACK = new URL('./bench-stack.sh', import.meta.url).pathname;
const psql = (sql) => execFileSync('psql', [DB, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (sql) => psql(sql).split('|');

const login = await (await fetch(`${API}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: seed.email, password: seed.password }) })).json();
const H = { Authorization: `Bearer ${login.accessToken}`, 'X-Organization-Id': seed.org, 'Content-Type': 'application/json' };
const org = seed.org;
psql(`DELETE FROM monitors WHERE organization_id = '${org}' AND name LIKE 'wb-%'`);
psql(`UPDATE monitors SET active = false, status = 'PAUSED' WHERE organization_id = '${org}' AND active`);

// ---------- A: check throughput
execFileSync(STACK, ['stop-worker'], { stdio: 'ignore' });
psql(`INSERT INTO monitors (id, organization_id, name, url, check_interval_seconds, timeout_ms, failure_threshold, recovery_threshold, retry_count, retry_delay_ms, active, status, next_check_at)
      SELECT gen_random_uuid(), '${org}', 'wb-ok-' || g, 'http://localhost:19090/health', 10, 5000, 3, 2, 0, 0, true, 'PENDING', now() + make_interval(secs => (g % 10)) FROM generate_series(1, ${M}) g`);
execFileSync(STACK, ['start-worker'], { stdio: 'ignore' });
await sleep(15_000); // warm-up: every monitor checked at least once
const a0 = psql(`SELECT now()`);
await sleep(SECONDS * 1000);
const [checks, ok] = q(`SELECT count(*), count(*) FILTER (WHERE result = 'SUCCESS') FROM monitor_checks c JOIN monitors m ON m.id = c.monitor_id WHERE m.name LIKE 'wb-ok-%' AND c.started_at >= '${a0}'`);
const lag = q(`WITH g AS (SELECT extract(epoch FROM started_at - lag(started_at) OVER (PARTITION BY c.monitor_id ORDER BY started_at)) - 10 AS late
                 FROM monitor_checks c JOIN monitors m ON m.id = c.monitor_id WHERE m.name LIKE 'wb-ok-%' AND c.started_at >= '${a0}')
               SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY late)::numeric, 3), round(percentile_cont(0.95) WITHIN GROUP (ORDER BY late)::numeric, 3), round(percentile_cont(0.99) WITHIN GROUP (ORDER BY late)::numeric, 3), round(max(late)::numeric, 3) FROM g WHERE late IS NOT NULL`);
const dup = psql(`SELECT count(*) FROM (SELECT execution_id FROM monitor_checks GROUP BY 1 HAVING count(*) > 1) x`);
console.log(`## A: ${M} monitors every 10 s (demand ${M / 10} checks/s), ${SECONDS} s window`);
console.log(`checks persisted: ${checks} (${(Number(checks) / SECONDS).toFixed(1)}/s), successful ${ok}; duplicate execution ids: ${dup}`);
console.log(`interval drift (actual gap - 10 s) seconds: median ${lag[0]}, p95 ${lag[1]}, p99 ${lag[2]}, max ${lag[3]}`);
psql(`UPDATE monitors SET active = false, status = 'PAUSED' WHERE name LIKE 'wb-ok-%'`);

// ---------- B: outage burst
const policy = await (await fetch(`${API}/api/recovery/policies`, { method: 'POST', headers: H, body: JSON.stringify({
  name: `wb-policy-${Date.now()}`, actions: ['WEBHOOK'], initialDelaySeconds: 0, maxAttempts: 1, backoffBaseSeconds: 1, backoffMultiplier: 2, maxBackoffSeconds: 10,
  cooldownSeconds: 0, actionTimeoutSeconds: 5, verificationChecks: 1, verificationDelaySeconds: 1, requiresApproval: false, enabled: true, minSeverity: 'INFO',
  webhookUrl: 'http://localhost:19091/restart', webhookIdempotent: true }) })).json();
if (!policy.id) throw new Error(`policy: ${JSON.stringify(policy)}`);
const sinkBefore = (await (await fetch('http://localhost:19091/stats')).json()).posts;
const t0 = psql('SELECT now()');
psql(`INSERT INTO monitors (id, organization_id, name, url, check_interval_seconds, timeout_ms, failure_threshold, recovery_threshold, retry_count, retry_delay_ms, active, status, next_check_at, recovery_policy_id)
      SELECT gen_random_uuid(), '${org}', 'wb-down-' || g, 'http://localhost:19090/down', 10, 5000, 1, 1, 0, 0, true, 'PENDING', now(), '${policy.id}' FROM generate_series(1, ${B}) g`);
const stage = { incidents: null, alertsSent: null, recoveriesDone: null };
const deadline = Date.now() + 180_000;
let last;
while (Date.now() < deadline) {
  last = q(`SELECT
      (SELECT count(*) FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.name LIKE 'wb-down-%'),
      (SELECT count(*) FROM notification_events n JOIN monitors m ON m.id = n.monitor_id WHERE m.name LIKE 'wb-down-%' AND n.event_type = 'INCIDENT_OPENED' AND n.status = 'SENT'),
      (SELECT count(*) FROM recovery_executions r JOIN monitors m ON m.id = r.monitor_id WHERE m.name LIKE 'wb-down-%' AND r.finished_at IS NOT NULL),
      extract(epoch FROM now() - '${t0}'::timestamptz)`);
  const [inc, sent, rec, el] = last.map(Number);
  if (stage.incidents === null && inc >= B) stage.incidents = el;
  if (stage.alertsSent === null && sent >= B) stage.alertsSent = el;
  if (stage.recoveriesDone === null && rec >= B) stage.recoveriesDone = el;
  if (stage.incidents !== null && stage.alertsSent !== null && stage.recoveriesDone !== null) break;
  await sleep(250);
}
const sinkAfter = (await (await fetch('http://localhost:19091/stats')).json()).posts;
const [perMonitorMax, activeDupes, execDupes] = q(`SELECT
   (SELECT coalesce(max(c), 0) FROM (SELECT count(*) c FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.name LIKE 'wb-down-%' GROUP BY i.monitor_id) x),
   (SELECT count(*) FROM (SELECT i.monitor_id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.name LIKE 'wb-down-%' AND i.status IN ('OPEN','ACKNOWLEDGED','INVESTIGATING') GROUP BY 1 HAVING count(*) > 1) y),
   (SELECT count(*) FROM (SELECT r.incident_id FROM recovery_executions r JOIN monitors m ON m.id = r.monitor_id WHERE m.name LIKE 'wb-down-%' GROUP BY 1 HAVING count(*) > 1) z)`);
const outcomes = psql(`SELECT string_agg(status || '=' || c, ', ') FROM (SELECT r.status, count(*) c FROM recovery_executions r JOIN monitors m ON m.id = r.monitor_id WHERE m.name LIKE 'wb-down-%' GROUP BY 1) x`);
const alertLat = q(`SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM n.sent_at - n.created_at))::numeric, 3), round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM n.sent_at - n.created_at))::numeric, 3), round(max(extract(epoch FROM n.sent_at - n.created_at))::numeric, 3)
                    FROM notification_events n JOIN monitors m ON m.id = n.monitor_id WHERE m.name LIKE 'wb-down-%' AND n.status = 'SENT'`);
console.log(`\n## B: ${B} monitors go down at once (failure threshold 1), webhook alert channel + webhook recovery policy`);
console.log(`all ${B} incidents open after ${stage.incidents?.toFixed(1) ?? 'n/a'} s; all ${B} INCIDENT_OPENED alerts SENT after ${stage.alertsSent?.toFixed(1) ?? 'n/a'} s; all ${B} recovery executions finished after ${stage.recoveriesDone?.toFixed(1) ?? 'n/a'} s (last poll: ${last.join(' / ')})`);
console.log(`alert queue delay (created -> sent) s: median ${alertLat[0]}, p95 ${alertLat[1]}, max ${alertLat[2]}; webhook sink received ${sinkAfter - sinkBefore} POSTs (alerts + recovery actions)`);
console.log(`recovery outcomes: ${outcomes}; max incidents per monitor: ${perMonitorMax}; monitors with >1 active incident: ${activeDupes}; incidents with >1 recovery execution: ${execDupes}`);
psql(`UPDATE monitors SET active = false, status = 'PAUSED' WHERE name LIKE 'wb-%'`);
