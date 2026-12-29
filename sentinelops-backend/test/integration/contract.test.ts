import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROUTE_DOCS } from '../../src/http/router.js';
import { createTestApp, type TestApp } from '../support/app.js';

/**
 * Route parity: every operation in the Java backend's generated OpenAPI document must exist in the Node backend
 * with the same method and path template, and the React client's calls must all resolve to a Node route.
 */
const ROOT = resolve(import.meta.dirname, '../../..');
const DEFERRED = new Set<string>([
  // Empty since migration Phase 6: every Java operation is implemented.
]);

function javaOperations(): string[] {
  const doc = JSON.parse(readFileSync(resolve(ROOT, 'docs/openapi.json'), 'utf8')) as { paths: Record<string, Record<string, unknown>> };
  const ops: string[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const m of Object.keys(item)) {
      if (['get', 'post', 'put', 'delete', 'patch'].includes(m)) ops.push(`${m.toUpperCase()} ${path.replace(/\{[^}]+\}/g, '{id}')}`);
    }
  }
  return ops.sort();
}

function frontendCalls(): string[] {
  const src = readFileSync(resolve(ROOT, 'sentinelops-frontend/src/services/index.ts'), 'utf8');
  const out: string[] = [];
  const re = /api\.(get|post|put|delete)(?:<[^(]*>)?\(\s*[`'"]([^`'"?]+)/g;
  for (let m = re.exec(src); m; m = re.exec(src)) out.push(`${m[1]!.toUpperCase()} ${m[2]!.replace(/\$\{[^}]+\}/g, '{id}')}`);
  return [...new Set(out)].sort();
}

describe('API contract parity with the Java backend', () => {
  let t: TestApp;
  beforeAll(() => {
    t = createTestApp();
  });
  afterAll(() => t.close());

  const nodeOps = () => new Set(ROUTE_DOCS.map((d) => `${d.method.toUpperCase()} ${d.path.replace(/\{[^}]+\}/g, '{id}')}`));

  it('implements every Java REST operation (except the documented Phase 6 deferral)', () => {
    const java = javaOperations();
    expect(java.length).toBeGreaterThan(70);
    const have = nodeOps();
    const missing = java.filter((op) => !have.has(op) && !DEFERRED.has(op));
    expect(missing).toEqual([]);
  });

  it('adds no operation the Java backend did not have', () => {
    const java = new Set(javaOperations());
    const extra = [...nodeOps()].filter((op) => !java.has(op));
    expect(extra).toEqual([]);
  });

  it('serves every endpoint the React client calls', () => {
    const calls = frontendCalls();
    expect(calls.length).toBeGreaterThan(50);
    const have = nodeOps();
    expect(calls.filter((c) => !have.has(c) && !DEFERRED.has(c))).toEqual([]);
  });

  it('publishes an OpenAPI 3 document and Swagger UI', async () => {
    const doc = await request(t.app).get('/v3/api-docs');
    expect(doc.status).toBe(200);
    expect(doc.body.openapi).toMatch(/^3\./);
    expect(Object.keys(doc.body.paths)).toContain('/api/monitors/{id}');
    expect(doc.body.components.securitySchemes).toBeDefined();
    const ui = await request(t.app).get('/swagger-ui/');
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('swagger');
    expect((await request(t.app).get('/swagger-ui.html')).status).toBe(302);
  });
});
