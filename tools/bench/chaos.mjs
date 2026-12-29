// Failure drills on the bench stack (API node 1 + worker) with M healthy monitors checked every 10 s.
// Each drill measures checks persisted per 5 s window before, during and after the fault, plus duplicates.
//   1) Redis stopped for 20 s   2) worker SIGKILL, restarted after 10 s   3) PostgreSQL stopped for 15 s
//   4) PostgreSQL connection exhaustion (max_connections filled) for 15 s while the API serves requests
//   5) API SIGKILL during requests, restarted after 5 s
// Usage: node tools/bench/chaos.mjs [M=600]
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
const M = Number(process.argv[2] ?? 600);
const DB = 'postgresql://sentinelops:sentinelops@localhost:5432/sentinelops_bench';
const STACK = new URL('./bench-stack.sh', import.meta.url).pathname;
const RUN = '/tmp/sentinelops-bench';
const seed = JSON.parse(readFileSync(`${RUN}/seed.json`, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const psql = (sql) => { for (let i = 0; ; i++) { try { return execFileSync('psql', [DB, '-qAt', '-c', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { if (i > 60) throw e; execFileSync('sleep', ['1']); } } };
const sh = (cmd) => execFileSync('bash', ['-c', cmd], { stdio: 'ignore' });
const org = seed.org;

psql(`DELETE FROM monitors WHERE organization_id = '${org}' AND name LIKE 'wb-%'`);
psql(`UPDATE monitors SET active = false, status = 'PAUSED' WHERE organization_id = '${org}' AND active`);
psql(`INSERT INTO monitors (id, organization_id, name, url, check_interval_seconds, timeout_ms, failure_threshold, recovery_threshold, retry_count, retry_delay_ms, active, status, next_check_at)
      SELECT gen_random_uuid(), '${org}', 'wb-chaos-' || g, 'http://localhost:19090/health', 10, 5000, 3, 2, 0, 0, true, 'PENDING', now() + make_interval(secs => (g % 10)) FROM generate_series(1, ${M}) g`);
execFileSync(STACK, ['start-worker'], { stdio: 'ignore' });
await sleep(15_000);

function windows(from, to) {
  return psql(`SELECT string_agg(n::text, ' ' ORDER BY w) FROM (SELECT floor(extract(epoch FROM c.started_at - '${from}'::timestamptz) / 5) w, count(*) n
                 FROM monitor_checks c JOIN monitors m ON m.id = c.monitor_id WHERE m.name LIKE 'wb-chaos-%' AND c.started_at >= '${from}' AND c.started_at < '${to}' GROUP BY 1) x`);
}
const dupes = () => psql(`SELECT count(*) FROM (SELECT execution_id FROM monitor_checks GROUP BY 1 HAVING count(*) > 1) x`);
const incidents = () => psql(`SELECT count(*) FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.name LIKE 'wb-chaos-%'`);
const health = async (port) => { try { const r = await fetch(`http://localhost:${port}/actuator/health/readiness`); return `${r.status} ${(await r.text()).slice(0, 80)}`; } catch (e) { return `unreachable (${e.cause?.code ?? e.message})`; } };

async function drill(name, before, fault, during, heal, after) {
  const t0 = psql('SELECT now()');
  await sleep(before * 1000);
  const notes = [];
  await fault(notes);
  await sleep(during * 1000);
  await heal(notes);
  await sleep(after * 1000);
  const t1 = psql('SELECT now()');
  console.log(`\n## ${name}`);
  console.log(`checks per 5 s window (expected ~${M / 2}): ${windows(t0, t1)}`);
  console.log(`duplicate execution ids: ${dupes()}; incidents opened for these healthy monitors: ${incidents()}`);
  for (const n of notes) console.log(n);
}

await drill('Redis stopped for 20 s', 10, async (n) => { sh('service redis-server stop'); n.push(`worker readiness during: ${await health(19081)}`); }, 20,
  async (n) => { n.push(`API readiness during: ${await health(19080)}`); sh('service redis-server start'); }, 25);
await drill('worker SIGKILL, restarted 10 s later', 10, async () => { sh(`kill -9 $(cat ${RUN}/worker.pid)`); }, 10,
  async () => { execFileSync(STACK, ['start-worker'], { stdio: 'ignore' }); }, 25);
await drill('PostgreSQL stopped for 15 s', 10, async (n) => { sh('service postgresql stop'); await sleep(2000); n.push(`API readiness during: ${await health(19080)}`); }, 13,
  async (n) => { sh('service postgresql start'); for (let i = 0; i < 50; i++) { try { sh('pg_isready -q'); break; } catch { await sleep(200); } } n.push(`worker readiness 5 s after restart: ${(await sleep(5000), await health(19081))}`); }, 25);

// Connection exhaustion: hold every free connection slot with idle sessions, then call the API.
let holders = [];
await drill('PostgreSQL connections exhausted for 15 s', 10, async (n) => {
  const max = Number(psql('SHOW max_connections')) - Number(psql('SELECT count(*) FROM pg_stat_activity')) - 3; // keep superuser reserve
  holders = Array.from({ length: Math.max(0, max) }, () => spawn('psql', [DB, '-qAt', '-c', 'SELECT pg_sleep(17)'], { stdio: 'ignore' }));
  await sleep(2000);
  const codes = {};
  const login = await (await fetch('http://localhost:19080/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: seed.email, password: seed.password }) }).catch(() => null))?.json().catch(() => null);
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`http://localhost:19080/api/incidents?page=${i % 5}&size=25`, { headers: { Authorization: `Bearer ${login?.accessToken}`, 'X-Organization-Id': org } }).catch(() => null);
    codes[r?.status ?? 'error'] = (codes[r?.status ?? 'error'] ?? 0) + 1;
  }
  n.push(`held ${holders.length} connections; 40 API reads during exhaustion -> ${JSON.stringify(codes)} (login ${login?.accessToken ? 'ok' : 'failed'})`);
}, 13, async (n) => {
  await Promise.all(holders.map((h) => new Promise((r) => (h.exitCode !== null ? r() : h.on('exit', r)))));
  await sleep(1000);
  const r = await fetch('http://localhost:19080/actuator/health/readiness');
  n.push(`after release: API readiness ${r.status}`);
}, 20);

await drill('API SIGKILL during requests, restarted 5 s later', 5, async (n) => {
  sh(`kill -9 $(cat ${RUN}/api1.pid)`);
  n.push(`API during: ${await health(19080)}`);
}, 5, async (n) => {
  const t = Date.now();
  execFileSync(STACK, ['start-api1'], { stdio: 'ignore' });
  n.push(`API ready again ${((Date.now() - t) / 1000).toFixed(1)} s after restart command: ${await health(19080)}`);
}, 15);

psql(`UPDATE monitors SET active = false, status = 'PAUSED' WHERE name LIKE 'wb-chaos-%'`);
