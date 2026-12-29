import express, { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../../src/config/env.js';
import { ApiException } from '../../src/common/errors.js';
import { createApp } from '../../src/http/app.js';
import { HealthRegistry } from '../../src/ops/health.js';
import { Metrics } from '../../src/ops/metrics.js';
import { opsRouter } from '../../src/ops/routes.js';

const config = loadConfig({ OPS_USERNAME: 'ops', OPS_PASSWORD: 'ops-secret' });
const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

function testApp(health = new HealthRegistry()) {
  const metrics = new Metrics('all');
  const api = Router();
  api.get('/api/boom', () => {
    throw new Error('db password=hunter2 exploded');
  });
  api.get('/api/missing', () => {
    throw ApiException.notFound('Monitor');
  });
  api.post('/api/validate', (req) => {
    z.object({ name: z.string().min(1), interval: z.number().int().min(10) }).parse(req.body);
  });
  api.get('/api/conflict', () => {
    throw Object.assign(new Error('duplicate key'), { code: '23505' });
  });
  api.get('/api/prisma-conflict', () => {
    throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
  });
  api.get('/api/db-down', () => {
    throw Object.assign(new Error("Invalid `prisma.incident.findMany()` invocation:\n\nCan't reach database server at 127.0.0.1:5432"), { code: 'P1001' });
  });
  api.get('/api/pool-timeout', () => {
    throw Object.assign(new Error('Timed out fetching a new connection from the connection pool'), { code: 'P2024' });
  });
  api.get('/api/nulls', (_req, res) => {
    res.json({ id: 'a', description: null, nested: { x: null, y: 1 }, count: 3n, when: new Date('2026-01-01T00:00:00Z') });
  });
  api.get('/api/async', async () => {
    await new Promise((r) => setTimeout(r, 1));
    throw ApiException.forbidden('nope');
  });
  return { app: createApp({ config, metrics, routers: [opsRouter(config, health, metrics), api] }), metrics };
}

describe('HTTP error contract (same body as the former Spring ApiError)', () => {
  const { app } = testApp();

  it('maps ApiException with status, code, path and correlation id', async () => {
    const res = await request(app).get('/api/missing?x=1').set('X-Correlation-Id', 'abcDEF12-test');
    expect(res.status).toBe(404);
    expect(res.headers['x-correlation-id']).toBe('abcDEF12-test');
    expect(res.body).toMatchObject({ status: 404, code: 'NOT_FOUND', message: 'Monitor not found', path: '/api/missing', correlationId: 'abcDEF12-test' });
    expect(new Date(res.body.timestamp).toString()).not.toBe('Invalid Date');
    expect(res.body).not.toHaveProperty('errors');
  });

  it('handles rejected promises from async handlers', async () => {
    const res = await request(app).get('/api/async');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('replaces unsafe inbound correlation ids', async () => {
    const res = await request(app).get('/api/missing').set('X-Correlation-Id', 'bad id<script>');
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.correlationId).toBe(res.headers['x-correlation-id']);
  });

  it('reports validation failures per field', async () => {
    const res = await request(app).post('/api/validate').send({ name: '', interval: 5 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors.map((e: { field: string }) => e.field).sort()).toEqual(['interval', 'name']);
  });

  it('rejects malformed JSON without echoing parser details', async () => {
    const res = await request(app).post('/api/validate').set('Content-Type', 'application/json').send('{"name":');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST', message: 'Malformed request' });
  });

  it('maps integrity violations (pg SQLSTATE and Prisma codes) to 409', async () => {
    for (const path of ['/api/conflict', '/api/prisma-conflict']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'The request conflicts with existing data' });
    }
  });

  it('never leaks internal error details', async () => {
    const res = await request(app).get('/api/boom');
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' });
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
    expect(res.body).not.toHaveProperty('stack');
  });

  it('maps an unreachable database or exhausted pool to a retryable 503 without details', async () => {
    for (const path of ['/api/db-down', '/api/pool-timeout']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable, please retry' });
      expect(JSON.stringify(res.body)).not.toMatch(/5432|prisma/i);
    }
  });

  it('returns a JSON 404 for unknown routes', async () => {
    const res = await request(app).delete('/api/unknown');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('omits null properties and serialises dates/bigints like Jackson', async () => {
    const res = await request(app).get('/api/nulls');
    expect(res.body).toEqual({ id: 'a', nested: { y: 1 }, count: 3, when: '2026-01-01T00:00:00.000Z' });
  });
});

describe('security headers and CORS', () => {
  const { app } = testApp();

  it('sets CSP, frame, referrer and cache headers', async () => {
    const res = await request(app).get('/api/missing');
    expect(res.headers['content-security-policy']).toBe("default-src 'self';frame-ancestors 'none';object-src 'none'");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('allows configured origins with credentials and rejects others', async () => {
    const ok = await request(app)
      .options('/api/monitors')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Authorization, X-Organization-Id');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    expect(ok.headers['access-control-allow-headers']).toContain('X-Organization-Id');
    expect(ok.headers['access-control-max-age']).toBe('3600');

    const evil = await request(app).options('/api/monitors').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('ops endpoints (former actuator)', () => {
  it('exposes only the aggregate health status publicly, details to ops', async () => {
    const health = new HealthRegistry();
    health.register('db', async () => ({ status: 'UP', details: { database: 'PostgreSQL' } }));
    health.register('redis', async () => ({ status: 'UP' }));
    const { app } = testApp(health);

    const pub = await request(app).get('/actuator/health');
    expect(pub.status).toBe(200);
    expect(pub.body).toEqual({ status: 'UP', groups: ['liveness', 'readiness'] });

    const ops = await request(app).get('/actuator/health').set('Authorization', basic('ops', 'ops-secret'));
    expect(ops.body.components.db).toEqual({ status: 'UP', details: { database: 'PostgreSQL' } });
  });

  it('returns 503 when a component is down and readiness follows the database', async () => {
    const health = new HealthRegistry();
    health.register('db', async () => {
      throw new Error('\nInvalid `prisma.$queryRaw()` invocation:\n\nCan\'t reach database server at 127.0.0.1:5432');
    });
    health.register('redis', async () => ({ status: 'UP' }));
    const { app } = testApp(health);
    const res = await request(app).get('/actuator/health').set('Authorization', basic('ops', 'ops-secret'));
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('DOWN');
    expect(res.body.components.db.details.error).toBe("Can't reach database server at 127.0.0.1:5432");
    expect((await request(app).get('/actuator/health/readiness')).status).toBe(503);
    expect((await request(app).get('/actuator/health/liveness')).body).toEqual({ status: 'UP' });
  });

  it('protects metrics with basic auth', async () => {
    const { app, metrics } = testApp();
    metrics.checksExecuted.inc({ result: 'SUCCESS' });
    expect((await request(app).get('/actuator/prometheus')).status).toBe(401);
    const wrong = await request(app).get('/actuator/prometheus').set('Authorization', basic('ops', 'nope'));
    expect(wrong.status).toBe(401);
    expect(wrong.headers['www-authenticate']).toContain('Basic');

    const prom = await request(app).get('/actuator/prometheus').set('Authorization', basic('ops', 'ops-secret'));
    expect(prom.status).toBe(200);
    expect(prom.text).toContain('sentinel_checks_executed_total{result="SUCCESS",application="sentinelops",role="all"} 1');

    await request(app).get('/actuator/health');
    const names = await request(app).get('/actuator/metrics').set('Authorization', basic('ops', 'ops-secret'));
    expect(names.body.names).toEqual(expect.arrayContaining(['sentinel_jobs_pending', 'http_server_requests_seconds', 'process_cpu_seconds_total']));
    const one = await request(app).get('/actuator/metrics/sentinel_checks_executed_total').set('Authorization', basic('ops', 'ops-secret'));
    expect(one.body.measurements[0]).toMatchObject({ value: 1, tags: { result: 'SUCCESS' } });
    expect((await request(app).get('/actuator/metrics/nope').set('Authorization', basic('ops', 'ops-secret'))).status).toBe(404);
  });

  it('records request metrics by route template, not raw URL', async () => {
    const { app, metrics } = testApp();
    await request(app).get('/api/missing');
    await request(app).get('/api/does-not-exist/123');
    const text = await metrics.registry.metrics();
    expect(text).toContain('uri="/api/missing"');
    expect(text).toContain('uri="NOT_FOUND"');
    expect(text).not.toContain('does-not-exist');
  });
});

it('express app factory is usable standalone', () => {
  expect(typeof express).toBe('function');
});
