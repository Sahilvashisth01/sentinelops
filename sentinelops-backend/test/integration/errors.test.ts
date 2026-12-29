import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestApp, registerUser, type Session, type TestApp } from '../support/app.js';

/** Error and header contract of the fully wired API (the shapes the React client's error handling depends on). */
describe('error and header contract (full application)', () => {
  let t: TestApp;
  let s: Session;
  beforeAll(async () => {
    t = createTestApp({ CORS_ALLOWED_ORIGINS: 'http://localhost:5173' });
    s = await registerUser(t.app);
  });
  afterAll(() => t.close());

  const ERROR_KEYS = ['timestamp', 'status', 'code', 'message', 'path', 'correlationId'];

  it('answers wrong methods with 405 METHOD_NOT_ALLOWED', async () => {
    const res = await api(t.app, s).put('/api/incidents', {});
    expect(res.status).toBe(405);
    expect(res.body).toMatchObject({ status: 405, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' });
  });

  it('answers malformed JSON and bad path ids with 400 Malformed request', async () => {
    const bad = await request(t.app).post('/api/monitors').set('Authorization', `Bearer ${s.token}`).set('X-Organization-Id', s.orgId).set('Content-Type', 'application/json').send('{"name":');
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe('Malformed request');
    for (const k of ERROR_KEYS) expect(bad.body).toHaveProperty(k);
    const badId = await api(t.app, s).get('/api/monitors/not-a-uuid');
    expect(badId.status).toBe(400);
    expect(badId.body.message).toBe('Malformed request');
    const wrongType = await api(t.app, s).post('/api/monitors', { name: 'x', url: 'https://example.com', checkIntervalSeconds: 'often' });
    expect(wrongType.status).toBe(400);
  });

  it('validates before authorizing the body but after authenticating', async () => {
    // Unauthenticated callers never reach validation (no information leak about payload rules).
    const anon = await request(t.app).post('/api/monitors').send({});
    expect(anon.status).toBe(401);
    expect(anon.body).toEqual({ status: 401, code: 'UNAUTHORIZED', message: 'Authentication required' });
  });

  it('echoes safe correlation ids and sets security headers on API responses', async () => {
    const res = await api(t.app, s).get('/api/monitors').set('X-Correlation-Id', 'abc-12345');
    expect(res.headers['x-correlation-id']).toBe('abc-12345');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['content-security-policy']).toBeDefined();
    const err = await api(t.app, s).get('/api/monitors/00000000-0000-4000-8000-000000000000').set('X-Correlation-Id', 'trace-xyz');
    expect(err.body.correlationId).toBe('trace-xyz');
    expect(err.body.path).toBe('/api/monitors/00000000-0000-4000-8000-000000000000');
  });

  it('applies the CORS allowlist to preflight requests', async () => {
    const ok = await request(t.app).options('/api/monitors').set('Origin', 'http://localhost:5173').set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'authorization,x-organization-id,content-type');
    expect(ok.status).toBeLessThan(300);
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await request(t.app).options('/api/monitors').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('maps unique-constraint races to 409 instead of 500', async () => {
    const slug = `race-${Date.now().toString(36)}`;
    const results = await Promise.all(Array.from({ length: 6 }, () => api(t.app, s).post('/api/status-pages', { title: 'Race', slug })));
    const codes = results.map((r) => r.status).sort();
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(5);
    expect(results.every((r) => r.status !== 500)).toBe(true);
  });
});
