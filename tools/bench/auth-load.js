// k6 sign-in and token-refresh load. BCrypt cost 12 makes sign-in deliberately CPU heavy.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
const BASE = __ENV.BASE || 'http://localhost:19080';
const seed = JSON.parse(open(__ENV.SEED || '/tmp/sentinelops-bench/seed.json'));
const VUS = Number(__ENV.VUS || 10);
export const options = {
  scenarios: { auth: { executor: 'constant-vus', vus: VUS, duration: __ENV.DURATION || '30s', gracefulStop: '10s' } },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  thresholds: Object.fromEntries(['auth.login', 'auth.refresh', 'auth.me'].flatMap((n) => [[`http_req_duration{name:${n}}`, ['max>=0']], [`http_reqs{name:${n}}`, ['count>=0']]])),
};
export default function () {
  // One account per virtual user (all users sharing one account would serialize on that user's row).
  const email = seed.users[(exec.vu.idInTest - 1) % seed.users.length];
  const login = http.post(`${BASE}/api/auth/login`, JSON.stringify({ email, password: seed.password }), { headers: { 'Content-Type': 'application/json' }, tags: { name: 'auth.login' } });
  check(login, { 'auth.login 200': (r) => r.status === 200 });
  const refresh = http.post(`${BASE}/api/auth/refresh`, null, { tags: { name: 'auth.refresh' } });
  check(refresh, { 'auth.refresh 200': (r) => r.status === 200 });
  const me = http.get(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${login.json('accessToken')}` }, tags: { name: 'auth.me' } });
  check(me, { 'auth.me 200': (r) => r.status === 200 });
}
export function handleSummary(data) {
  return { [__ENV.OUT || `/tmp/sentinelops-bench/auth-${VUS}.json`]: JSON.stringify(data) };
}
