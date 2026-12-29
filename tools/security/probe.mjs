// Live security probe against a running SentinelOps API. Usage: node probe.mjs http://localhost:18080
// Prints one line per check: PASS/FAIL/INFO. Read-only apart from creating throwaway accounts.
const BASE = process.argv[2] ?? 'http://localhost:8080';
const results = [];
const rec = (status, name, detail = '') => { results.push({ status, name, detail }); console.log(`${status.padEnd(4)} ${name}${detail ? ' :: ' + detail : ''}`); };
const MON = (o) => ({ httpMethod: 'GET', checkIntervalSeconds: 300, timeoutMs: 5000, maxResponseTimeMs: 2000, retryCount: 0, retryDelayMs: 0, failureThreshold: 2, recoveryThreshold: 1, degradedThreshold: 3, active: false, ...o });
const rnd = () => Math.random().toString(36).slice(2, 8);
async function http(method, path, { body, token, org, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  if (org) h['X-Organization-Id'] = org;
  const res = await fetch(BASE + path, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: 'manual' });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, text, json };
}
async function account(label) {
  const email = `probe-${label}-${rnd()}@example.com`;
  const r = await http('POST', '/api/auth/register', { body: { email, password: 'ProbePassword123', fullName: `Probe ${label}`, organizationName: `Probe Org ${label}` } });
  if (r.status !== 201 && r.status !== 200) throw new Error(`register ${r.status} ${r.text}`);
  const orgs = await http('GET', '/api/organizations', { token: r.json.accessToken });
  return { email, token: r.json.accessToken, refresh: r.headers.get('set-cookie'), orgId: orgs.json[0].id, userId: r.json.user.id };
}

const a = await account('a');
const b = await account('b');

// --- headers
{
  const r = await http('GET', '/api/monitors', { token: a.token, org: a.orgId });
  const need = { 'x-content-type-options': 'nosniff', 'x-frame-options': /DENY|SAMEORIGIN/, 'referrer-policy': /./, 'content-security-policy': /default-src/ };
  for (const [k, v] of Object.entries(need)) {
    const got = r.headers.get(k);
    rec(got && (typeof v === 'string' ? got === v : v.test(got)) ? 'PASS' : 'FAIL', `header ${k}`, got ?? 'missing');
  }
  rec(r.headers.get('x-powered-by') ? 'FAIL' : 'PASS', 'no X-Powered-By', r.headers.get('x-powered-by') ?? '');
  rec(r.headers.get('cache-control')?.includes('no-store') ? 'PASS' : 'INFO', 'API responses not cached', r.headers.get('cache-control') ?? 'none');
}
// --- CORS
{
  const r = await fetch(BASE + '/api/monitors', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' } });
  const acao = r.headers.get('access-control-allow-origin');
  rec(acao === null ? 'PASS' : 'FAIL', 'CORS rejects foreign origin', `ACAO=${acao}`);
}
// --- auth token tampering
{
  const [h, p] = a.token.split('.');
  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') + '.' + p + '.';
  rec((await http('GET', '/api/auth/me', { token: none })).status === 401 ? 'PASS' : 'FAIL', 'alg=none token rejected');
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  payload.sub = b.userId;
  const forged = h + '.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.' + a.token.split('.')[2];
  rec((await http('GET', '/api/auth/me', { token: forged })).status === 401 ? 'PASS' : 'FAIL', 'payload-tampered token rejected');
  rec((await http('GET', '/api/auth/me', { headers: { Authorization: 'Bearer garbage' } })).status === 401 ? 'PASS' : 'FAIL', 'garbage token rejected');
}
// --- BOLA / IDOR across organizations
{
  const m = await http('POST', '/api/monitors', { token: a.token, org: a.orgId, body: MON({ name: 'probe', url: 'https://example.com/' }) });
  const id = m.json?.id;
  rec(id ? 'INFO' : 'FAIL', 'created monitor in org A', String(m.status));
  const viaB = await http('GET', `/api/monitors/${id}`, { token: b.token, org: b.orgId });
  rec(viaB.status === 404 ? 'PASS' : 'FAIL', 'org B cannot read org A monitor by id', String(viaB.status));
  const hdr = await http('GET', `/api/monitors/${id}`, { token: b.token, org: a.orgId });
  rec(hdr.status === 403 ? 'PASS' : 'FAIL', 'org B cannot select org A via header', String(hdr.status));
  const del = await http('DELETE', `/api/monitors/${id}`, { token: b.token, org: b.orgId });
  rec(del.status === 404 ? 'PASS' : 'FAIL', 'org B cannot delete org A monitor', String(del.status));
  const put = await http('PUT', `/api/organizations/${a.orgId}`, { token: b.token, org: b.orgId, body: { name: 'pwned' } });
  rec([403, 404].includes(put.status) ? 'PASS' : 'FAIL', 'org B cannot rename org A', String(put.status));
  // mass assignment: client-supplied ownership/state fields ignored
  const ma = await http('POST', '/api/monitors', { token: a.token, org: a.orgId, body: MON({ name: 'ma', url: 'https://example.com/', organizationId: b.orgId, id: '00000000-0000-0000-0000-000000000001', status: 'UP', createdBy: b.userId, consecutiveFailures: 99 }) });
  const inB = await http('GET', `/api/monitors/${ma.json?.id}`, { token: b.token, org: b.orgId });
  rec(ma.json?.id !== '00000000-0000-0000-0000-000000000001' && inB.status === 404 && ma.json?.status !== 'UP' ? 'PASS' : 'FAIL', 'mass assignment of id/org/status ignored', `id=${ma.json?.id} status=${ma.json?.status}`);
  await http('DELETE', `/api/monitors/${ma.json?.id}`, { token: a.token, org: a.orgId });
  await http('DELETE', `/api/monitors/${id}`, { token: a.token, org: a.orgId });
}
// --- register cannot set privileged fields
{
  const email = `probe-ma-${rnd()}@example.com`;
  const r = await http('POST', '/api/auth/register', { body: { email, password: 'ProbePassword123', fullName: 'X', emailVerified: true, role: 'ADMIN' } });
  rec(r.json?.user?.emailVerified === false ? 'PASS' : 'FAIL', 'register ignores emailVerified', JSON.stringify(r.json?.user?.emailVerified));
}
// --- injection in sort / filters
{
  for (const q of ['sort=password_hash,asc', "sort=name;DROP TABLE users,asc", "status=UP' OR '1'='1", 'q=%27%20OR%201%3D1--', 'sort=__proto__,asc']) {
    const r = await http('GET', `/api/monitors?${q}`, { token: a.token, org: a.orgId });
    rec(r.status === 400 || (r.status === 200 && (r.json?.content?.length ?? 0) === 0) ? 'PASS' : 'FAIL', `injection attempt ${q}`, `${r.status} ${r.text.slice(0, 80)}`);
  }
}
// --- prototype pollution in JSON
{
  const r = await http('PUT', '/api/auth/me', { token: a.token, raw: '{"fullName":"PP","__proto__":{"isAdmin":true},"constructor":{"prototype":{"polluted":1}}}', headers: { 'Content-Type': 'application/json' } });
  const me = await http('GET', '/api/auth/me', { token: a.token });
  rec(r.status < 500 && ({}).polluted === undefined ? 'PASS' : 'FAIL', 'prototype pollution payload harmless', `${r.status}`);
  void me;
}
// --- error leakage
{
  const bad = await http('POST', '/api/monitors', { token: a.token, org: a.orgId, raw: '{"name":', headers: { 'Content-Type': 'application/json' } });
  rec(bad.status === 400 && !/at |node_modules|SyntaxError|stack/i.test(bad.text) ? 'PASS' : 'FAIL', 'malformed JSON gives clean 400', `${bad.status} ${bad.text.slice(0, 100)}`);
  const uuid = await http('GET', '/api/monitors/not-a-uuid', { token: a.token, org: a.orgId });
  rec([400, 404].includes(uuid.status) && !/prisma|P20|invalid input syntax/i.test(uuid.text) ? 'PASS' : 'FAIL', 'invalid id gives clean error', `${uuid.status} ${uuid.text.slice(0, 100)}`);
  const unknown = await http('GET', '/api/does-not-exist', { token: a.token });
  rec(unknown.status === 404 && !/Cannot GET/.test(unknown.text) ? 'PASS' : 'FAIL', 'unknown route gives JSON 404', `${unknown.status} ${unknown.text.slice(0, 80)}`);
  const big = await http('POST', '/api/monitors', { token: a.token, org: a.orgId, raw: JSON.stringify({ name: 'x'.repeat(3_000_000) }), headers: { 'Content-Type': 'application/json' } });
  rec(big.status === 413 ? 'PASS' : 'FAIL', 'oversized body rejected (413)', String(big.status));
}
// --- user enumeration
{
  const known = await http('POST', '/api/auth/login', { body: { email: a.email, password: 'WrongPassword123' } });
  const unknown = await http('POST', '/api/auth/login', { body: { email: `nobody-${rnd()}@example.com`, password: 'WrongPassword123' } });
  rec(known.status === unknown.status && known.json?.message === unknown.json?.message ? 'PASS' : 'FAIL', 'login error identical for known/unknown email', `${known.status}/${unknown.status}`);
  const fk = await http('POST', '/api/auth/forgot-password', { body: { email: a.email } });
  const fu = await http('POST', '/api/auth/forgot-password', { body: { email: `nobody-${rnd()}@example.com` } });
  rec(fk.json?.message === fu.json?.message ? 'PASS' : 'FAIL', 'forgot-password response identical', '');
  rec(fk.json?.devToken ? 'INFO' : 'PASS', 'forgot-password exposes dev token', fk.json?.devToken ? 'yes (EXPOSE_DEV_TOKENS on in this env)' : 'no');
}
// --- invitation bound to the invited email
{
  const inv = await http('POST', `/api/organizations/${a.orgId}/members`, { token: a.token, org: a.orgId, body: { email: `someone-else-${rnd()}@example.com`, role: 'MEMBER' } });
  const tok = inv.json?.devInviteToken;
  if (tok) {
    const acc = await http('POST', '/api/organizations/invitations/accept', { token: b.token, body: { token: tok } });
    rec([403, 404, 400, 409].includes(acc.status) ? 'PASS' : 'FAIL', 'invitation cannot be accepted by a different account', `${acc.status} ${acc.text.slice(0, 80)}`);
  } else rec('INFO', 'invitation token not exposed; skipped', String(inv.status));
}
// --- RBAC: viewer cannot write
{
  const v = await account('viewer');
  const inv = await http('POST', `/api/organizations/${a.orgId}/members`, { token: a.token, org: a.orgId, body: { email: v.email, role: 'VIEWER' } });
  if (inv.json?.devInviteToken) await http('POST', '/api/organizations/invitations/accept', { token: v.token, body: { token: inv.json.devInviteToken } });
  const w = await http('POST', '/api/monitors', { token: v.token, org: a.orgId, body: MON({ name: 'v', url: 'https://example.com/' }) });
  rec(w.status === 403 ? 'PASS' : 'FAIL', 'viewer cannot create monitor', String(w.status));
  const k = await http('POST', `/api/organizations/${a.orgId}/api-keys`, { token: v.token, org: a.orgId, body: { name: 'k', role: 'ADMIN' } });
  rec(k.status === 403 ? 'PASS' : 'FAIL', 'viewer cannot mint API key', String(k.status));
  const role = await http('POST', `/api/organizations/${a.orgId}/members`, { token: v.token, org: a.orgId, body: { email: v.email, role: 'ADMIN' } });
  rec(role.status === 403 ? 'PASS' : 'FAIL', 'viewer cannot invite/escalate', String(role.status));
}
// --- secrets not echoed
{
  const c = await http('POST', '/api/notifications/channels', { token: a.token, org: a.orgId, body: { name: 'sec', type: 'WEBHOOK', config: { webhookUrl: 'https://example.com/hook', secret: 'super-secret-value-123' }, minSeverity: 'INFO', notifyOnOpen: true, notifyOnResolve: true, notifyOnEscalation: true, monitorIds: [], cooldownSeconds: 60, enabled: true } });
  const list = await http('GET', '/api/notifications/channels', { token: a.token, org: a.orgId });
  rec(c.status === 201 && !c.text.includes('super-secret-value-123') && !list.text.includes('super-secret-value-123') && !list.text.includes('example.com/hook') ? 'PASS' : 'FAIL', 'channel secret and URL not returned', '');
  const m = await http('POST', '/api/monitors', { token: a.token, org: a.orgId, body: MON({ name: 'auth', url: 'https://example.com/', authType: 'BEARER', auth: { token: 'bearer-secret-xyz' } }) });
  const got = await http('GET', `/api/monitors/${m.json?.id}`, { token: a.token, org: a.orgId });
  rec(m.status === 201 && !m.text.includes('bearer-secret-xyz') && !got.text.includes('bearer-secret-xyz') ? 'PASS' : 'FAIL', 'monitor credential not returned', '');
}
// --- SSRF
{
  for (const url of ['http://127.0.0.1:18080/actuator/health', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://localhost:6379/', 'file:///etc/passwd', 'http://0x7f000001/', 'http://10.0.0.1/']) {
    const r = await http('POST', '/api/monitors/test', { token: a.token, org: a.orgId, body: MON({ name: 's', url }) });
    const blocked = r.status === 400 || r.json?.result === 'FAILURE' && /block|not allowed|private|ssrf|forbidden/i.test(JSON.stringify(r.json));
    rec(blocked ? 'PASS' : 'FAIL', `SSRF blocked ${url}`, `${r.status} ${r.text.slice(0, 90)}`);
  }
}
// --- ops endpoints
{
  const h = await http('GET', '/actuator/health');
  rec(!/password|secret|DATABASE_URL|postgresql:\/\//i.test(h.text) ? 'PASS' : 'FAIL', 'public health hides details', h.text.slice(0, 80));
  const p = await http('GET', '/actuator/prometheus');
  // Through the nginx entry point /actuator is not proxied at all (the SPA's index.html answers), which is also safe.
  const notExposed = p.status === 200 && /^\s*<!doctype html>/i.test(p.text) && !/# HELP/.test(p.text);
  rec(p.status === 401 || notExposed ? 'PASS' : 'FAIL', 'metrics need ops credentials', notExposed ? 'not exposed by the proxy' : String(p.status));
}
// --- session revocation semantics
{
  const login = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: a.email, password: 'ProbePassword123' }) });
  const tok = (await login.json()).accessToken;
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  rec(login.headers.get('set-cookie')?.match(/HttpOnly/i) && login.headers.get('set-cookie')?.match(/SameSite=(Strict|Lax)/i) ? 'PASS' : 'FAIL', 'refresh cookie HttpOnly + SameSite', login.headers.get('set-cookie')?.replace(/=[^;]+;/, '=…;'));
  await http('POST', '/api/auth/change-password', { token: tok, body: { currentPassword: 'ProbePassword123', newPassword: 'ProbePassword456' } });
  const after = await http('GET', '/api/auth/me', { token: tok });
  rec(after.status === 401 ? 'PASS' : 'FAIL', 'access token rejected after password change', String(after.status));
  const ref = await http('POST', '/api/auth/refresh', { headers: { Cookie: cookie } });
  rec(ref.status === 401 ? 'PASS' : 'FAIL', 'refresh token rejected after password change', String(ref.status));
}
const fails = results.filter((r) => r.status === 'FAIL').length;
console.log(`\n${results.length} checks, ${fails} FAIL`);
process.exit(fails ? 1 : 0);
