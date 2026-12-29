// SentinelOps demo target API - a deliberately controllable service used to simulate outages and recovery.
// No dependencies. Modes: up | down (HTTP 503) | slow (latency) | error (500) | timeout (never answers) | badbody
const http = require('http');

const PORT = Number(process.env.PORT || 8080);
const ADMIN_TOKEN = process.env.DEMO_ADMIN_TOKEN || 'demo-admin-token';
let mode = process.env.DEMO_MODE || 'up';
let slowMs = 2500;
let requests = 0;
let recoveries = 0;
const recoveriesByTag = {}; // ?tag=<x> on the hook URL lets concurrent tests count their own calls

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 10000) req.destroy(); });
    req.on('end', () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health' || url.pathname === '/api/health') {
    requests++;
    switch (mode) {
      case 'down': return json(res, 503, { status: 'unavailable' });
      case 'error': return json(res, 500, { status: 'error', message: 'Internal failure' });
      case 'timeout': return; // never respond
      case 'badbody': return json(res, 200, { status: 'starting' });
      case 'slow': return setTimeout(() => json(res, 200, { status: 'ok', mode }), slowMs);
      default: return json(res, 200, { status: 'ok', mode, requests });
    }
  }
  const authorized = req.headers['x-admin-token'] === ADMIN_TOKEN;
  if (url.pathname === '/admin/mode' && req.method === 'POST') {
    if (!authorized) return json(res, 401, { error: 'unauthorized' });
    const body = JSON.parse((await readBody(req)) || '{}');
    if (!['up', 'down', 'slow', 'error', 'timeout', 'badbody'].includes(body.mode)) return json(res, 400, { error: 'bad mode' });
    mode = body.mode;
    if (body.slowMs) slowMs = Number(body.slowMs);
    console.log(`mode -> ${mode}`);
    return json(res, 200, { mode });
  }
  if (url.pathname === '/admin/state') return json(res, 200, { mode, requests, recoveries, recoveriesByTag });
  // Recovery webhook: emulates a "restart service" hook. Restores the service after a short delay.
  if (url.pathname === '/hooks/restart' && req.method === 'POST') {
    const body = await readBody(req);
    recoveries++;
    const tag = url.searchParams.get('tag');
    if (tag) recoveriesByTag[tag] = (recoveriesByTag[tag] || 0) + 1;
    console.log(`recovery webhook called (${recoveries}) sig=${req.headers['x-sentinelops-signature'] ? 'yes' : 'no'} body=${body.slice(0, 200)}`);
    setTimeout(() => { mode = 'up'; console.log('service restarted -> up'); }, 1500);
    return json(res, 202, { accepted: true });
  }
  if (url.pathname === '/hooks/alerts' && req.method === 'POST') {
    const body = await readBody(req);
    console.log(`alert webhook: ${body.slice(0, 300)}`);
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, () => console.log(`demo-api listening on ${PORT} (mode=${mode})`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
