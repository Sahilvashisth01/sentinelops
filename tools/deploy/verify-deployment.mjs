// End-to-end verification of a running Docker Compose deployment (base + dev overlay for demo-api and Mailpit).
// Everything goes through the public nginx entry point, like a real user:
//   node tools/deploy/verify-deployment.mjs
// Env: BASE (http://localhost:8088), DEMO_ADMIN (http://localhost:9090), DEMO_INTERNAL (http://demo-api:8080),
//      DEMO_ADMIN_TOKEN, MAILPIT (http://localhost:8025). Requires the frontend's node_modules (Playwright) and
//      system Chrome at PW_CHROME_PATH (optional) for the browser step.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const requireFrontend = createRequire(join(root, 'sentinelops-frontend', 'package.json'));
const { chromium } = requireFrontend('@playwright/test');
const { Client } = requireFrontend('@stomp/stompjs');

const BASE = process.env.BASE ?? 'http://localhost:8088';
const DEMO_ADMIN = process.env.DEMO_ADMIN ?? 'http://localhost:9090';
const DEMO_INTERNAL = process.env.DEMO_INTERNAL ?? 'http://demo-api:8080';
const DEMO_TOKEN = process.env.DEMO_ADMIN_TOKEN ?? 'demo-admin-token';
const MAILPIT = process.env.MAILPIT ?? 'http://localhost:8025';
const PASSWORD = 'DeployCheck123!';

const results = [];
const step = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(fn, { timeout = 90_000, every = 1000 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return undefined;
    await sleep(every);
  }
}
async function http(method, path, { token, org, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (org) headers['X-Organization-Id'] = org;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text };
}
async function demoMode(mode) {
  const r = await fetch(`${DEMO_ADMIN}/admin/mode`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': DEMO_TOKEN }, body: JSON.stringify({ mode }) });
  if (r.status !== 200) throw new Error(`demo mode ${mode}: ${r.status}`);
}
async function register(label) {
  const email = `deploy-${label}-${Date.now()}@example.com`;
  const r = await http('POST', '/api/auth/register', { body: { email, password: PASSWORD, fullName: `Deploy ${label}`, organizationName: `Deploy ${label} ${Date.now()}` } });
  if (r.status !== 201) throw new Error(`register ${r.status} ${r.text}`);
  return { email, token: r.json.accessToken, org: r.json.defaultOrganizationId };
}
function stomp(token) {
  const events = [];
  const errors = [];
  const client = new Client({
    brokerURL: BASE.replace(/^http/, 'ws') + '/ws',
    connectHeaders: { Authorization: `Bearer ${token}` },
    reconnectDelay: 0,
    heartbeatIncoming: 0,
    heartbeatOutgoing: 0,
  });
  client.onStompError = (f) => errors.push(f.headers.message ?? 'error');
  const ready = new Promise((resolve) => { client.onConnect = () => resolve(true); });
  client.activate();
  return { client, events, errors, ready, sub: (dest) => client.subscribe(dest, (m) => events.push(JSON.parse(m.body))) };
}

await demoMode('up');

// 1. Login (register, then sign in through the API exactly as the login form does)
const a = await register('a');
const login = await http('POST', '/api/auth/login', { body: { email: a.email, password: PASSWORD } });
step('1. login through nginx', login.status === 200 && !!login.json?.accessToken, `HTTP ${login.status}`);
a.token = login.json.accessToken;
const A = { token: a.token, org: a.org };

// realtime subscriber for organization A
const live = stomp(a.token);
await live.ready;
live.sub(`/topic/org.${a.org}`);

// alert channels: Mailpit e-mail, demo webhook, and a Slack channel that cannot be reached from this network
const mailTo = `oncall-${Date.now()}@example.com`;
const ch = (name, type, config) => http('POST', '/api/notifications/channels', { ...A, body: { name, type, config, minSeverity: 'INFO', notifyOnOpen: true, notifyOnResolve: true, notifyOnEscalation: true, monitorIds: [], cooldownSeconds: 0, enabled: true } });
const chEmail = await ch('Deploy e-mail', 'EMAIL', { recipients: [mailTo] });
const chHook = await ch('Deploy webhook', 'WEBHOOK', { webhookUrl: `${DEMO_INTERNAL}/hooks/alerts`, secret: 'deploy-webhook-secret-value' });
const chSlack = await ch('Deploy Slack', 'SLACK', { webhookUrl: 'https://hooks.slack.com/services/T000/B000/deploycheckslacktoken' });
step('alert channels created (email, webhook, slack)', [chEmail, chHook, chSlack].every((r) => r.status === 201), [chEmail, chHook, chSlack].map((r) => r.status).join(','));
step('channel secrets not returned by the API', !JSON.stringify([chHook.json, chSlack.json]).includes('deploy-webhook-secret-value') && !JSON.stringify(chSlack.json).includes('deploycheckslacktoken'));

// approval-gated recovery policy that calls the demo "restart" hook
const tag = `deploy${Date.now()}`;
const policy = await http('POST', '/api/recovery/policies', { ...A, body: {
  name: 'Deploy restart', actions: ['RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM'], initialDelaySeconds: 0, maxAttempts: 2,
  backoffBaseSeconds: 2, backoffMultiplier: 2, maxBackoffSeconds: 10, cooldownSeconds: 0, actionTimeoutSeconds: 5,
  verificationChecks: 2, verificationDelaySeconds: 2, requiresApproval: true,
  webhookUrl: `${DEMO_INTERNAL}/hooks/restart?tag=${tag}`, webhookIdempotent: false, minSeverity: 'WARNING' } });
step('recovery policy (approval required)', policy.status === 201, `HTTP ${policy.status}`);

// 2. Create a monitor
const mon = await http('POST', '/api/monitors', { ...A, body: {
  name: `Deploy API ${Date.now()}`, url: `${DEMO_INTERNAL}/health`, httpMethod: 'GET', checkIntervalSeconds: 10, timeoutMs: 3000,
  maxResponseTimeMs: 2000, retryCount: 0, retryDelayMs: 0, failureThreshold: 2, recoveryThreshold: 6, degradedThreshold: 3,
  recoveryPolicyId: policy.json?.id } });
step('2. create monitor', mon.status === 201, `HTTP ${mon.status}`);
const monitorId = mon.json.id;
const up = await poll(async () => (await http('GET', `/api/monitors/${monitorId}`, A)).json?.status === 'UP', { timeout: 60_000 });
step('worker executes checks, monitor UP', !!up);

// browser on the dashboard (live updates without reload)
const browser = await chromium.launch(process.env.PW_CHROME_PATH ? { executablePath: process.env.PW_CHROME_PATH } : {});
const page = await (await browser.newContext()).newPage();
await page.goto(`${BASE}/login`);
await page.getByLabel('E-mail', { exact: true }).fill(a.email);
await page.getByLabel('Password').fill(PASSWORD);
await page.getByRole('button', { name: 'Sign in' }).click();
await page.getByRole('heading', { name: 'Overview' }).waitFor({ timeout: 30_000 });
await page.goto(`${BASE}/monitors/${monitorId}`);
await page.getByText('UP', { exact: true }).first().waitFor({ timeout: 30_000 });
step('browser signed in via nginx, monitor page shows UP', true);

// 3. Trigger a DOWN event
await demoMode('down');
const t0 = Date.now();
// 4. Incident created
const incident = await poll(async () => (await http('GET', `/api/incidents?monitorId=${monitorId}&state=all`, A)).json?.content?.[0], { timeout: 90_000 });
step('3-4. outage detected, incident created', !!incident, incident ? `${incident.severity} ${incident.status} after ${((Date.now() - t0) / 1000).toFixed(1)} s` : 'none');
const liveDown = await page.getByText('DOWN', { exact: true }).first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
step('10a. browser shows DOWN live (no reload)', liveDown);

// 5. notifications
const deliveries = async () => (await http('GET', '/api/notifications/deliveries?size=100', A)).json?.content ?? [];
const opened = await poll(async () => {
  const d = (await deliveries()).filter((x) => x.eventType === 'INCIDENT_OPENED');
  const s = Object.fromEntries(d.map((x) => [x.channelName, x.status]));
  return s['Deploy e-mail'] === 'SENT' && s['Deploy webhook'] === 'SENT' && s['Deploy Slack'] && s['Deploy Slack'] !== 'PENDING' ? s : undefined;
}, { timeout: 60_000 });
step('5a. e-mail and webhook alerts SENT', !!opened, JSON.stringify(opened ?? (await deliveries()).map((x) => `${x.channelName}:${x.eventType}:${x.status}`)));
const mail = await poll(async () => {
  const r = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent('to:' + mailTo)}`)).json();
  return r.messages_count > 0 ? r.messages[0] : undefined;
}, { timeout: 30_000 });
step('5b. e-mail received by SMTP server (Mailpit)', !!mail, mail ? `subject "${mail.Subject}"` : 'none');
const slack = (await deliveries()).find((x) => x.channelName === 'Deploy Slack' && x.eventType === 'INCIDENT_OPENED');
step('5c. unreachable Slack recorded as failed with retry, not dropped', !!slack && slack.status !== 'SENT', slack ? `${slack.status}, attempts ${slack.attempts}, next ${slack.nextAttemptAt ?? '-'}, error "${(slack.lastError ?? '').slice(0, 80)}"` : 'none');

// 6. Approve recovery
const exec = await poll(async () => {
  const list = (await http('GET', `/api/recovery/executions/by-incident/${incident.id}`, A)).json ?? [];
  return list.find((e) => e.status === 'PENDING_APPROVAL');
}, { timeout: 60_000 });
step('6a. recovery waits for approval', !!exec, exec?.status ?? 'none');
const restartsBefore = (await (await fetch(`${DEMO_ADMIN}/admin/state`)).json()).recoveriesByTag[tag] ?? 0;
step('6b. nothing executed before approval', restartsBefore === 0, `restart hook calls: ${restartsBefore}`);
const approve = await http('POST', `/api/recovery/executions/${exec.id}/approve`, A);
step('6c. approve recovery', approve.status === 200, `HTTP ${approve.status}`);

// 7-9. Execute, verify, resolve
const done = await poll(async () => {
  const d = (await http('GET', `/api/incidents/${incident.id}`, A)).json;
  return d?.incident?.status === 'RESOLVED' ? d : undefined;
}, { timeout: 90_000 });
const execAfter = ((await http('GET', `/api/recovery/executions/by-incident/${incident.id}`, A)).json ?? [])[0];
const restarts = (await (await fetch(`${DEMO_ADMIN}/admin/state`)).json()).recoveriesByTag[tag] ?? 0;
step('7. recovery webhook executed exactly once', restarts === 1, `calls: ${restarts}`);
const verified = (execAfter?.steps ?? []).filter((s) => s.action === 'VERIFY' && s.status === 'SUCCEEDED');
step('8. verification health checks passed', execAfter?.status === 'SUCCEEDED' && verified.length === 2, `${execAfter?.status}, ${verified.length} verify steps`);
const lastVerify = Math.max(...verified.map((s) => Date.parse(s.createdAt)));
step('9. incident resolved only after verification', !!done && Date.parse(done.incident.resolvedAt) >= lastVerify, done ? `outcome ${done.incident.recoveryOutcome}` : 'not resolved');
const liveResolved = await page.getByText('UP', { exact: true }).first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
step('10b. browser shows recovery live (no reload)', liveResolved);
const types = new Set(live.events.map((e) => e.type));
step('10c. STOMP events received', ['MONITOR_STATUS_CHANGED', 'INCIDENT_CREATED', 'RECOVERY_STARTED', 'INCIDENT_RESOLVED'].every((t) => types.has(t)), [...types].join(','));
const resolvedMail = await poll(async () => {
  const r = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent('to:' + mailTo)}`)).json();
  return r.messages_count >= 2 ? r.messages_count : undefined;
}, { timeout: 30_000 });
step('resolution e-mail delivered', !!resolvedMail, `${resolvedMail ?? 0} messages to the on-call address`);

// Organization isolation
const b = await register('b');
const B = { token: b.token, org: b.org };
const bRead = await http('GET', `/api/incidents/${incident.id}`, B);
const bMon = await http('GET', `/api/monitors/${monitorId}`, B);
const bHeader = await http('GET', '/api/monitors', { token: b.token, org: a.org });
const bApprove = await http('POST', `/api/recovery/executions/${exec.id}/approve`, B);
const bList = await http('GET', '/api/incidents?state=all', B);
step('isolation: org B cannot read A incident/monitor', bRead.status === 404 && bMon.status === 404, `${bRead.status}/${bMon.status}`);
step('isolation: org B cannot select org A', bHeader.status === 403, `HTTP ${bHeader.status}`);
step('isolation: org B cannot approve A recovery', bApprove.status === 404, `HTTP ${bApprove.status}`);
step('isolation: org B incident list empty', bList.status === 200 && bList.json.content.length === 0);
const spy = stomp(b.token);
await spy.ready;
spy.client.subscribe(`/topic/org.${a.org}`, () => {}, { receipt: 'r1' });
await sleep(1500);
step('isolation: org B STOMP subscription to org A rejected', spy.errors.length > 0, spy.errors.join(';'));

await http('POST', `/api/monitors/${monitorId}/pause`, A);
await browser.close();
live.client.deactivate();
spy.client.deactivate();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
