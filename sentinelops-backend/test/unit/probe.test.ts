import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CryptoService } from '../../src/common/crypto.js';
import { MonitorSecrets } from '../../src/monitor/monitorSecrets.js';
import { CheckRunner, type CheckTarget } from '../../src/monitoring/checkRunner.js';
import { classify, ConnectTimeoutError, sanitize } from '../../src/monitoring/failure.js';
import { SafeHttpClient, USER_AGENT, type HostLookup } from '../../src/monitoring/safeHttpClient.js';
import { SsrfGuard } from '../../src/security/ssrf.js';
import { TargetServer } from '../support/target.js';

/**
 * Monitoring probe against a real local HTTP server (the WireMock-style scenarios of the Java MonitoringProbeTest):
 * real sockets, real timeouts, real DNS hook. localhost is allowlisted exactly like the Java test configuration.
 */
const crypto = new CryptoService(Buffer.alloc(32, 7).toString('base64'));
const secrets = new MonitorSecrets(crypto);
let target: TargetServer;
let closedPort: number;
let guard: SsrfGuard;
let client: SafeHttpClient;
let runner: CheckRunner;
let fakeDns: Map<string, string[] | Error>;

const dns: HostLookup = async (host) => {
  const v = fakeDns.get(host);
  if (v instanceof Error) throw v;
  if (v) return v;
  if (host === 'localhost') return ['127.0.0.1'];
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
};

function mon(o: Partial<CheckTarget> = {}): CheckTarget {
  return {
    url: target.url('/ok'),
    httpMethod: 'GET',
    requestBody: null,
    requestHeadersEnc: null,
    authConfigEnc: null,
    authType: 'NONE',
    timeoutMs: 2000,
    followRedirects: false,
    retryCount: 0,
    retryDelayMs: 0,
    expectedStatusCodes: '200-299',
    expectedBodyContains: null,
    expectedJsonPath: null,
    expectedJsonValue: null,
    maxResponseTimeMs: 1000,
    ...o,
  };
}

beforeAll(async () => {
  target = await new TargetServer().start();
  const tmp = await new TargetServer().start();
  closedPort = tmp.port;
  await tmp.stop();
  guard = new SsrfGuard([80, 443, target.port, closedPort], ['localhost'], ['postgres', 'redis']);
  client = new SafeHttpClient(guard, 1000, 1024 * 1024, 3, dns);
  runner = new CheckRunner(client, secrets);
});
afterAll(async () => {
  client.close();
  await target.stop();
});

describe('monitoring probe', () => {
  it('records a healthy response with status, latency and size', async () => {
    target.on('/ok', { status: 200, body: 'all good' });
    const e = await runner.run(mon());
    expect(e.outcome).toMatchObject({ result: 'SUCCESS', failureType: null, httpStatus: 200, responseSize: 8 });
    expect(e.outcome.responseTimeMs).toBeGreaterThanOrEqual(0);
    expect(e.retries).toBe(0);
    expect(e.completedAt.getTime()).toBeGreaterThanOrEqual(e.startedAt.getTime());
    const req = target.requests.at(-1)!;
    expect(req.headers['user-agent']).toBe(USER_AGENT);
  });

  it('classifies HTTP 5xx and unexpected 4xx, and honours expected status expressions', async () => {
    target.on('/500', { status: 503, body: 'down' });
    target.on('/404', { status: 404 });
    expect((await runner.run(mon({ url: target.url('/500') }))).outcome).toMatchObject({ result: 'FAILURE', failureType: 'HTTP_5XX', message: 'HTTP 503 server error', httpStatus: 503 });
    expect((await runner.run(mon({ url: target.url('/404') }))).outcome).toMatchObject({ result: 'FAILURE', failureType: 'UNEXPECTED_STATUS', message: 'Unexpected HTTP 404, expected 200-299' });
    expect((await runner.run(mon({ url: target.url('/404'), expectedStatusCodes: '200,4xx' }))).outcome.result).toBe('SUCCESS');
  });

  it('classifies connection refused', async () => {
    const e = await runner.run(mon({ url: `http://localhost:${closedPort}/` }));
    expect(e.outcome).toMatchObject({ result: 'FAILURE', failureType: 'CONNECTION_REFUSED', message: 'Connection refused', httpStatus: null });
  });

  it('classifies DNS failures (injected resolver and the system resolver)', async () => {
    fakeDns.set('api.example.com', Object.assign(new Error('getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' }));
    expect((await runner.run(mon({ url: `http://api.example.com:${target.port}/` }))).outcome).toMatchObject({ failureType: 'DNS_FAILURE', message: 'Host name could not be resolved' });
    const real = new SafeHttpClient(guard, 1000, 1024, 0);
    try {
      const e = await new CheckRunner(real, secrets).run(mon({ url: 'http://sentinelops-nonexistent-host.invalid/' }));
      expect(e.outcome.failureType).toBe('DNS_FAILURE');
    } finally {
      real.close();
    }
  });

  it('enforces the request timeout and does not wait for slow servers', async () => {
    target.on('/hang', { status: 200, delayMs: 3000 });
    const t0 = Date.now();
    const e = await runner.run(mon({ url: target.url('/hang'), timeoutMs: 300 }));
    expect(e.outcome).toMatchObject({ result: 'FAILURE', failureType: 'TIMEOUT', message: 'Request timed out' });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('marks slow but successful responses as DEGRADED (HIGH_LATENCY)', async () => {
    target.on('/slow', { status: 200, body: 'ok', delayMs: 250 });
    const e = await runner.run(mon({ url: target.url('/slow'), maxResponseTimeMs: 100 }));
    expect(e.outcome.result).toBe('DEGRADED');
    expect(e.outcome.failureType).toBe('HIGH_LATENCY');
    expect(e.outcome.responseTimeMs).toBeGreaterThanOrEqual(250);
    expect(e.outcome.message).toMatch(/^Response time \d+ ms exceeded threshold of 100 ms$/);
  });

  it('validates body text and JSON paths, including malformed JSON', async () => {
    target.on('/json', { status: 200, body: JSON.stringify({ status: 'ok', db: { up: true }, items: [1, 2] }), headers: { 'content-type': 'application/json' } });
    target.on('/html', { status: 200, body: '<html>oops</html>' });
    const ok = mon({ url: target.url('/json') });
    expect((await runner.run({ ...ok, expectedBodyContains: '"ok"' })).outcome.result).toBe('SUCCESS');
    expect((await runner.run({ ...ok, expectedBodyContains: 'nope' })).outcome).toMatchObject({ failureType: 'UNEXPECTED_BODY', message: 'Response body does not contain the expected text' });
    expect((await runner.run({ ...ok, expectedJsonPath: '$.status', expectedJsonValue: 'ok' })).outcome.result).toBe('SUCCESS');
    expect((await runner.run({ ...ok, expectedJsonPath: '$.db.up', expectedJsonValue: 'true' })).outcome.result).toBe('SUCCESS');
    expect((await runner.run({ ...ok, expectedJsonPath: '$.status', expectedJsonValue: 'degraded' })).outcome).toMatchObject({
      failureType: 'RESPONSE_VALIDATION',
      message: "JSON path $.status was 'ok', expected 'degraded'",
    });
    expect((await runner.run({ ...ok, expectedJsonPath: '$.missing' })).outcome).toMatchObject({ failureType: 'RESPONSE_VALIDATION', message: 'JSON path $.missing not found' });
    expect((await runner.run({ ...ok, expectedJsonPath: '$.items[*]', expectedJsonValue: '[1,2]' })).outcome.result).toBe('SUCCESS');
    expect((await runner.run(mon({ url: target.url('/html'), expectedJsonPath: '$.status' }))).outcome).toMatchObject({ failureType: 'MALFORMED_RESPONSE', message: 'Response is not valid JSON' });
  });

  it('decompresses gzip responses before validating', async () => {
    target.on('/gz', { status: 200, body: JSON.stringify({ status: 'ok' }), gzip: true });
    const e = await runner.run(mon({ url: target.url('/gz'), expectedJsonPath: '$.status', expectedJsonValue: 'ok' }));
    expect(e.outcome.result).toBe('SUCCESS');
  });

  it('aborts oversized responses', async () => {
    target.on('/big', { status: 200, bytes: 3 * 1024 * 1024 });
    const e = await runner.run(mon({ url: target.url('/big'), timeoutMs: 5000 }));
    expect(e.outcome).toMatchObject({ result: 'FAILURE', failureType: 'RESPONSE_TOO_LARGE', message: 'Response exceeded 1048576 bytes' });
  });

  it('classifies connection resets', async () => {
    target.on('/reset', { reset: true });
    const e = await runner.run(mon({ url: target.url('/reset') }));
    expect(e.outcome.failureType).toBe('CONNECTION_RESET');
  });

  it('does not follow redirects unless configured, and validates every hop', async () => {
    target.on('/r1', { status: 302, headers: { location: '/ok' } });
    target.on('/ok', { status: 200, body: 'fine' });
    expect((await runner.run(mon({ url: target.url('/r1') }))).outcome).toMatchObject({
      failureType: 'UNEXPECTED_STATUS',
      message: 'Unexpected HTTP 302, expected 200-299 (redirect not followed)',
    });
    expect((await runner.run(mon({ url: target.url('/r1'), followRedirects: true }))).outcome.result).toBe('SUCCESS');

    target.on('/to-internal', { status: 302, headers: { location: 'http://127.0.0.1:6379/' } });
    target.on('/to-metadata', { status: 301, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    for (const p of ['/to-internal', '/to-metadata']) {
      expect((await runner.run(mon({ url: target.url(p), followRedirects: true }))).outcome.failureType, p).toBe('BLOCKED_TARGET');
    }
    target.on('/loop', { status: 302, headers: { location: '/loop' } });
    const loop = await runner.run(mon({ url: target.url('/loop'), followRedirects: true }));
    expect(loop.outcome).toMatchObject({ failureType: 'BLOCKED_TARGET', message: 'Too many redirects' });
  });

  it('blocks DNS rebinding: names resolving to private addresses are never connected to', async () => {
    const before = target.requests.length;
    fakeDns.set('rebind.example.com', ['127.0.0.1']);
    fakeDns.set('mixed.example.com', ['93.184.216.34', '10.0.0.7']);
    for (const host of ['rebind.example.com', 'mixed.example.com']) {
      const e = await runner.run(mon({ url: `http://${host}:${target.port}/ok`, retryCount: 3, retryDelayMs: 10 }));
      expect(e.outcome.failureType, host).toBe('BLOCKED_TARGET');
      expect(e.retries, 'SSRF blocks are never retried').toBe(0);
    }
    expect(target.requests.length).toBe(before);
  });

  it('sends configured headers and credentials, and keeps secrets out of messages', async () => {
    const m = mon({
      url: target.url('/ok'),
      authType: 'BEARER',
      authConfigEnc: secrets.encryptMap({ token: 'tok-123' }),
      requestHeadersEnc: secrets.encryptMap({ 'X-Trace': 'abc' }),
    });
    await runner.run(m);
    const req = target.requests.at(-1)!;
    expect(req.headers.authorization).toBe('Bearer tok-123');
    expect(req.headers['x-trace']).toBe('abc');
    expect(sanitize('failed token=abc123 at https://x.test/a?apikey=zzz')).toBe('failed token=*** at https://x.test/a?***');
  });

  it('retries GET checks with exponential backoff and jitter, but never POST checks', async () => {
    target.on('/flaky', (n) => (n <= 2 ? { status: 503 } : { status: 200, body: 'ok' }));
    const t0 = Date.now();
    const e = await runner.run(mon({ url: target.url('/flaky'), retryCount: 3, retryDelayMs: 100 }));
    const took = Date.now() - t0;
    expect(e.outcome.result).toBe('SUCCESS');
    expect(e.retries).toBe(2);
    expect(target.hits('/flaky')).toBe(3);
    // delays: 100×[1,2) then 200×[1,2) → at least 300 ms, at most 600 ms (+ request time)
    expect(took).toBeGreaterThanOrEqual(300);
    expect(took).toBeLessThan(1500);

    target.on('/always-503', { status: 503 });
    const exhausted = await runner.run(mon({ url: target.url('/always-503'), retryCount: 2, retryDelayMs: 10 }));
    expect(exhausted.outcome.failureType).toBe('HTTP_5XX');
    expect(exhausted.retries).toBe(2);
    expect(target.hits('/always-503')).toBe(3);

    target.on('/post', { status: 503 });
    const post = await runner.run(mon({ url: target.url('/post'), httpMethod: 'POST', requestBody: '{"ping":1}', retryCount: 3, retryDelayMs: 10 }));
    expect(post.retries).toBe(0);
    expect(target.hits('/post')).toBe(1);
    expect(target.requests.at(-1)!.body).toBe('{"ping":1}');
  });

  it('skips body validation for HEAD checks', async () => {
    target.on('/head', { status: 200, body: 'ignored' });
    const e = await runner.run(mon({ url: target.url('/head'), httpMethod: 'HEAD', expectedBodyContains: 'never-there' }));
    expect(e.outcome.result).toBe('SUCCESS');
    expect(target.requests.at(-1)!.method).toBe('HEAD');
  });

  it('runs many checks concurrently without serialising on slow targets', async () => {
    target.on('/par', { status: 200, body: 'ok', delayMs: 300 });
    const t0 = Date.now();
    const results = await Promise.all(Array.from({ length: 40 }, () => runner.run(mon({ url: target.url('/par') }))));
    expect(results.every((r) => r.outcome.result === 'SUCCESS')).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000); // 40 × 300 ms sequentially would be 12 s
  });
});

describe('failure classification', () => {
  it('maps Node network error codes like the Java classifier mapped exceptions', () => {
    const err = (code: string, message = code) => Object.assign(new Error(message), { code });
    expect(classify(err('ECONNREFUSED')).type).toBe('CONNECTION_REFUSED');
    expect(classify(err('ENOTFOUND')).type).toBe('DNS_FAILURE');
    expect(classify(err('EAI_AGAIN')).type).toBe('DNS_FAILURE');
    expect(classify(new ConnectTimeoutError(5000))).toEqual({ type: 'CONNECTION_TIMEOUT', message: 'Connection timed out' });
    expect(classify(err('EHOSTUNREACH'))).toEqual({ type: 'CONNECTION_TIMEOUT', message: 'No route to host' });
    expect(classify(err('CERT_HAS_EXPIRED', 'certificate has expired')).type).toBe('TLS_ERROR');
    expect(classify(err('ERR_TLS_CERT_ALTNAME_INVALID')).type).toBe('TLS_ERROR');
    expect(classify(err('ECONNRESET', 'read ECONNRESET')).type).toBe('CONNECTION_RESET');
    expect(classify(err('ETIMEDOUT')).type).toBe('TIMEOUT');
    expect(classify(new Error('weird')).type).toBe('UNKNOWN');
    // Wrapped causes are unwrapped (axios wraps socket errors).
    expect(classify(Object.assign(new Error('wrapper'), { cause: err('ECONNREFUSED') })).type).toBe('CONNECTION_REFUSED');
  });
});

fakeDns = new Map();
