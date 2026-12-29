// k6 API load test. Each VU is one dashboard user looping through a realistic read-heavy mix with some writes.
// Usage: k6 run -e VUS=50 -e DURATION=60s -e BASE=http://localhost:19080 -e SEED=/tmp/sentinelops-bench/seed.json tools/bench/api-load.js
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';

// BASES: comma-separated API nodes; each VU sticks to one (like a load balancer with sticky sessions).
const NODES = (__ENV.BASES || __ENV.BASE || 'http://localhost:19080').split(',');
const BASE = NODES[0];
const seed = JSON.parse(open(__ENV.SEED || '/tmp/sentinelops-bench/seed.json'));
const VUS = Number(__ENV.VUS || 10);
const NAMES = ['health', 'monitors.list', 'monitors.get', 'incidents.list', 'incidents.get', 'alerts.history', 'analytics.overview', 'analytics.uptime', 'analytics.latency', 'analytics.incidents', 'monitors.create', 'monitors.delete', 'incidents.comment'];

export const options = {
  scenarios: { mix: { executor: 'constant-vus', vus: VUS, duration: __ENV.DURATION || '60s', gracefulStop: '10s' } },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  discardResponseBodies: true,
  // Always-true thresholds: they only make k6 report per-endpoint latency in the summary.
  thresholds: Object.fromEntries(NAMES.flatMap((n) => [[`http_req_duration{name:${n}}`, ['max>=0']], [`http_reqs{name:${n}}`, ['count>=0']]])),
};

export function setup() {
  const r = http.post(`${BASE}/api/auth/login`, JSON.stringify({ email: seed.email, password: seed.password }), { headers: { 'Content-Type': 'application/json' }, responseType: 'text' });
  if (r.status !== 200) throw new Error(`login failed ${r.status}`);
  return { token: r.json('accessToken') };
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

export default function (data) {
  const BASE = NODES[(exec.vu.idInTest - 1) % NODES.length];
  const h = { headers: { Authorization: `Bearer ${data.token}`, 'X-Organization-Id': seed.org, 'Content-Type': 'application/json' } };
  const get = (name, url) => check(http.get(`${BASE}${url}`, Object.assign({ tags: { name } }, h)), { [`${name} 2xx`]: (r) => r.status >= 200 && r.status < 300 });
  get('health', '/actuator/health');
  get('monitors.list', '/api/monitors?page=0&size=25&sort=name,asc');
  get('monitors.get', `/api/monitors/${pick(seed.monitorIds)}`);
  get('incidents.list', '/api/incidents?page=0&size=25');
  get('incidents.get', `/api/incidents/${pick(seed.incidentIds)}`);
  get('alerts.history', '/api/notifications/deliveries?page=0&size=25');
  get('analytics.overview', '/api/analytics/overview');
  get('analytics.uptime', `/api/analytics/uptime?range=${pick(['24h', '7d', '30d'])}`);
  get('analytics.latency', `/api/analytics/latency?range=${pick(['1h', '24h', '7d'])}&monitorId=${pick(seed.monitorIds)}`);
  get('analytics.incidents', '/api/analytics/incidents?range=30d');
  // Writes: one in five iterations creates and deletes a monitor and comments on an incident.
  if (exec.scenario.iterationInTest % 5 === 0) {
    const name = `load-${exec.vu.idInTest}-${exec.scenario.iterationInTest}`;
    const body = JSON.stringify({ name, url: 'http://localhost:19090/health', httpMethod: 'GET', checkIntervalSeconds: 300, timeoutMs: 5000, maxResponseTimeMs: 2000, retryCount: 0, retryDelayMs: 0, failureThreshold: 3, recoveryThreshold: 2, degradedThreshold: 3, active: false });
    const created = http.post(`${BASE}/api/monitors`, body, Object.assign({ tags: { name: 'monitors.create' }, responseType: 'text' }, h));
    check(created, { 'monitors.create 201': (r) => r.status === 201 });
    if (created.status === 201) {
      const del = http.del(`${BASE}/api/monitors/${created.json('id')}`, null, Object.assign({ tags: { name: 'monitors.delete' } }, h));
      check(del, { 'monitors.delete 204': (r) => r.status === 204 });
    }
    const c = http.post(`${BASE}/api/incidents/${pick(seed.incidentIds)}/comments`, JSON.stringify({ message: 'load test comment' }), Object.assign({ tags: { name: 'incidents.comment' } }, h));
    check(c, { 'incidents.comment 2xx': (r) => r.status >= 200 && r.status < 300 });
  }
}

export function handleSummary(data) {
  return { [__ENV.OUT || `/tmp/sentinelops-bench/api-${VUS}.json`]: JSON.stringify(data) };
}
