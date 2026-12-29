// WebSocket/STOMP benchmark against running API nodes (tools/bench/bench-stack.sh start + start2).
// Measures: connect+CONNECTED time, SUBSCRIBE receipt time, REST-change -> client delivery latency, Redis
// Pub/Sub fan-out throughput, and reconnection (with missed-event replay) when one API node goes away.
// Usage: node tools/bench/ws-bench.mjs [connections=1000] [nodes=http://localhost:19080,http://localhost:19082]
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const require = createRequire(new URL('../../sentinelops-backend/package.json', import.meta.url));
const { WebSocket } = require('ws');
const Redis = require('ioredis');

const N = Number(process.argv[2] ?? 1000);
const NODES = (process.argv[3] ?? 'http://localhost:19080,http://localhost:19082').split(',');
const seed = JSON.parse(readFileSync('/tmp/sentinelops-bench/seed.json', 'utf8'));
const STACK = new URL('./bench-stack.sh', import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)] : NaN; };
const stats = (label, arr) => console.log(`${label}: n=${arr.length} avg ${(arr.reduce((s, x) => s + x, 0) / arr.length).toFixed(1)} ms, median ${pct(arr, 50).toFixed(1)}, p95 ${pct(arr, 95).toFixed(1)}, p99 ${pct(arr, 99).toFixed(1)}, max ${arr.reduce((m, x) => (x > m ? x : m), -Infinity).toFixed(1)}`);

const frame = (cmd, headers = {}, body = '') => `${cmd}\n${Object.entries(headers).map(([k, v]) => `${k}:${v}`).join('\n')}\n\n${body}\u0000`;
function parse(buf) {
  return buf.split('\u0000').filter((s) => s.replace(/\n/g, '') !== '').map((raw) => {
    const s = raw.replace(/^\n+/, '');
    const i = s.indexOf('\n\n');
    const [cmd, ...hs] = s.slice(0, i).split('\n');
    return { cmd, headers: Object.fromEntries(hs.map((h) => [h.slice(0, h.indexOf(':')), h.slice(h.indexOf(':') + 1)])), body: s.slice(i + 2) };
  });
}

async function login() {
  const r = await fetch(`${NODES[0]}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: seed.email, password: seed.password }) });
  return (await r.json()).accessToken;
}

class Client {
  constructor(i, token) { this.i = i; this.token = token; this.node = NODES[i % NODES.length]; this.events = []; this.lastId = null; this.ids = new Set(); this.replayed = 0; this.dupes = 0; }
  open(node = this.node, resume = false) {
    this.node = node;
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      const ws = new WebSocket(node.replace('http', 'ws') + '/ws', ['v12.stomp']);
      this.ws = ws;
      let connected = false;
      ws.on('open', () => ws.send(frame('CONNECT', { 'accept-version': '1.2', host: 'sentinelops', 'heart-beat': '0,0', Authorization: `Bearer ${this.token}` })));
      ws.on('message', (data) => {
        const now = performance.now();
        for (const f of parse(data.toString())) {
          if (f.cmd === 'CONNECTED') {
            connected = true;
            this.connectMs = now - t0;
            const s0 = performance.now();
            this.onReceipt = () => { this.subscribeMs = performance.now() - s0; resolve(this); };
            ws.send(frame('SUBSCRIBE', { id: 'sub-0', destination: `/topic/org.${seed.org}`, receipt: 'r-0', ...(resume && this.lastId ? { 'x-last-event-id': this.lastId } : {}) }));
          } else if (f.cmd === 'RECEIPT') this.onReceipt?.();
          else if (f.cmd === 'MESSAGE') {
            const e = JSON.parse(f.body);
            if (e.id) { if (this.ids.has(e.id)) { this.dupes++; continue; } this.ids.add(e.id); this.lastId = e.id; }
            if (f.headers['x-replay'] === 'true') this.replayed++;
            this.events.push({ e, at: performance.timeOrigin + now });
          } else if (f.cmd === 'ERROR') reject(new Error(`client ${this.i}: ${f.headers.message}`));
        }
      });
      ws.on('close', () => { this.closed = true; if (!connected) reject(new Error(`client ${this.i} closed before CONNECTED`)); });
      ws.on('error', (e) => { if (!connected) reject(e); });
    });
  }
}

const token = await login();
const clients = Array.from({ length: N }, (_, i) => new Client(i, token));
console.log(`# ${N} STOMP clients over ${NODES.length} API node(s): ${NODES.join(', ')}`);
const tOpen = performance.now();
for (let i = 0; i < N; i += 100) await Promise.all(clients.slice(i, i + 100).map((c) => c.open()));
console.log(`opened ${N} sessions in ${((performance.now() - tOpen) / 1000).toFixed(1)} s (batches of 100)`);
stats('connect (TCP + WebSocket upgrade + STOMP CONNECTED)', clients.map((c) => c.connectMs));
stats('subscribe (SUBSCRIBE -> RECEIPT, includes membership check)', clients.map((c) => c.subscribeMs));

// 1) REST change -> every client: pause/resume a monitor through API node 1, 20 times.
const monitorId = seed.monitorIds[0];
const lat = [];
for (let k = 0; k < 20; k++) {
  const before = clients.map((c) => c.events.length);
  const t0 = performance.timeOrigin + performance.now();
  const action = k % 2 === 0 ? 'pause' : 'resume';
  const r = await fetch(`${NODES[0]}/api/monitors/${monitorId}/${action}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Organization-Id': seed.org } });
  if (r.status >= 300) throw new Error(`${action} ${r.status}`);
  const deadline = Date.now() + 10_000;
  while (clients.some((c, i) => !c.events.slice(before[i]).some((x) => x.e.type === 'MONITOR_STATUS_CHANGED')) && Date.now() < deadline) await sleep(5);
  clients.forEach((c, i) => { const hit = c.events.slice(before[i]).find((x) => x.e.type === 'MONITOR_STATUS_CHANGED'); if (hit) lat.push(hit.at - t0); });
}
stats('REST pause/resume -> MONITOR_STATUS_CHANGED at each client (end to end, incl. the REST call)', lat);
console.log(`deliveries: ${lat.length} of ${20 * N} expected`);

// 2) Pub/Sub fan-out: publish K events into Redis as a worker would; measure delivered messages per second.
const K = Number(process.env.WS_EVENTS ?? 500);
const redis = new Redis({ host: 'localhost', port: 6379, db: Number(process.env.BENCH_REDIS_DB ?? 7) });
const script = `local id = redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[2], '*', 'org', ARGV[3], 'e', ARGV[1])
redis.call('PUBLISH', KEYS[2], '{"id":"' .. id .. '",' .. string.sub(ARGV[1], 2))
return id`;
const base = clients.map((c) => c.events.length);
const tPub = performance.timeOrigin + performance.now();
const pubLat = [];
// 10 publishers in parallel (ioredis pipelines concurrent commands), like several workers publishing at once.
for (let k = 0; k < K; k += 10) {
  await Promise.all(Array.from({ length: Math.min(10, K - k) }, (_, j) => {
    const ev = { type: 'METRICS_UPDATED', organizationId: seed.org, payload: { bench: k + j, sentAt: performance.timeOrigin + performance.now() }, occurredAt: new Date().toISOString() };
    return redis.eval(script, 2, 'sentinel:events:log', 'sentinel:events', JSON.stringify(ev), 10000, seed.org);
  }));
}
const pubDone = performance.timeOrigin + performance.now();
const deadline2 = Date.now() + 30_000;
while (clients.some((c, i) => c.events.length - base[i] < K) && Date.now() < deadline2) await sleep(20);
const allDone = clients.reduce((m, c) => Math.max(m, c.events[c.events.length - 1]?.at ?? 0), 0);
let delivered = 0;
for (const [i, c] of clients.entries()) for (const x of c.events.slice(base[i])) if (x.e.payload?.sentAt) { delivered++; pubLat.push(x.at - x.e.payload.sentAt); }
console.log(`published ${K} events in ${(pubDone - tPub).toFixed(0)} ms (${(K / ((pubDone - tPub) / 1000)).toFixed(0)} events/s, 10 concurrent publishers)`);
console.log(`delivered ${delivered} of ${K * N} messages; last delivery ${(allDone - tPub).toFixed(0)} ms after the first publish => ${(delivered / ((allDone - tPub) / 1000)).toFixed(0)} messages/s to clients`);
stats('publish -> client latency under that burst', pubLat);

// 3) Reconnection: stop API node 2 while its clients are connected; they reconnect to node 1 with x-last-event-id
// and must get the events published while they were disconnected, without duplicates.
if (NODES.length > 1) {
  const moved = clients.filter((c) => c.node === NODES[1]);
  const tKill = performance.now();
  execFileSync(STACK, ['stop-api2'], { stdio: 'ignore' });
  for (let k = 0; k < 5; k++) await redis.eval(script, 2, 'sentinel:events:log', 'sentinel:events', JSON.stringify({ type: 'METRICS_UPDATED', organizationId: seed.org, payload: { gap: k }, occurredAt: new Date().toISOString() }), 10000, seed.org);
  const tRe = performance.now();
  for (let i = 0; i < moved.length; i += 100) await Promise.all(moved.slice(i, i + 100).map((c) => { c.replayed = 0; return c.open(NODES[0], true); }));
  console.log(`node 2 stopped (${(tRe - tKill).toFixed(0)} ms incl. graceful close); ${moved.length} clients reconnected to node 1 in ${(performance.now() - tRe).toFixed(0)} ms`);
  await sleep(1000);
  const gapSeen = moved.filter((c) => [0, 1, 2, 3, 4].every((g) => c.events.some((x) => x.e.payload?.gap === g))).length;
  console.log(`missed-event replay: ${gapSeen} of ${moved.length} reconnected clients received all 5 events published while disconnected; duplicates dropped by clients: ${clients.reduce((s, c) => s + c.dupes, 0)}`);
  execFileSync(STACK, ['start2'], { stdio: 'ignore' });
}
for (const c of clients) c.ws.close();
await redis.quit();
