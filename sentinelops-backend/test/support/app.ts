import type { Express } from 'express';
import request from 'supertest';
import { inject } from 'vitest';
import { createContext, type AppContext } from '../../src/bootstrap/context.js';
import { apiRouters, createModules, securityHandlers, type ModuleOverrides, type Modules } from '../../src/bootstrap/modules.js';
import { buildApp } from '../../src/bootstrap/server.js';
import { loadConfig } from '../../src/config/env.js';
import { PasswordHasher } from '../../src/auth/passwords.js';
import { RecordingMailSender } from '../../src/notification/mailer.js';

export const TEST_JWT_SECRET = 'integration-test-jwt-secret-at-least-32-bytes-long';

export function testEnv(extra: Record<string, string> = {}): Record<string, string> {
  const redis = inject('redis');
  return {
    NODE_ENV: 'test',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_HOST: redis.host,
    REDIS_PORT: String(redis.port),
    REDIS_DB: String(redis.db),
    JWT_SECRET: TEST_JWT_SECRET,
    RATE_LIMIT_ENABLED: 'false',
    // Tests assert analytics right after writing checks; the cache has its own test.
    ANALYTICS_CACHE_SECONDS: '0',
    EXPOSE_DEV_TOKENS: 'true',
    OPS_USERNAME: 'ops',
    OPS_PASSWORD: 'it-ops-pass',
    PUBLIC_BASE_URL: 'http://app.test',
    ...extra,
  };
}

export interface TestApp {
  ctx: AppContext;
  modules: Modules;
  app: Express;
  mail: RecordingMailSender;
  close(): Promise<void>;
}

/** Full API application (same wiring as production) against the test PostgreSQL + Redis. */
export function createTestApp(extraEnv: Record<string, string> = {}, overrides: ModuleOverrides = {}): TestApp {
  const ctx = createContext(loadConfig(testEnv(extraEnv)));
  const mail = new RecordingMailSender();
  // BCrypt cost 4 keeps the suite fast; production uses 12 (covered by a dedicated test).
  const modules = createModules(ctx, { mail, passwords: new PasswordHasher(4), ...overrides });
  const app = buildApp(ctx, { routers: apiRouters(ctx, modules), security: securityHandlers(ctx, modules) });
  return { ctx, modules, app, mail, close: () => ctx.lifecycle.shutdown(5000) };
}

export interface Session {
  token: string;
  userId: string;
  orgId: string;
  email: string;
  refreshCookie: string;
}

let seq = 0;
export function uniqueEmail(prefix = 'user') {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}@example.com`;
}

export const PASSWORD = 'correct-horse-42';

/** Registers a user with a fresh organization and returns its session. */
export async function registerUser(app: Express, opts: { email?: string; org?: string } = {}): Promise<Session> {
  const email = opts.email ?? uniqueEmail();
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email, password: PASSWORD, fullName: 'Test User', organizationName: opts.org ?? 'Acme Corp' });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    token: res.body.accessToken,
    userId: res.body.user.id,
    orgId: res.body.defaultOrganizationId,
    email,
    refreshCookie: refreshCookieOf(res.headers['set-cookie']),
  };
}

export function refreshCookieOf(setCookie: string | string[] | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const c = list.find((x) => x.startsWith('so_refresh='));
  return c ? c.split(';')[0]! : '';
}

/** Authenticated request helper scoped to an organization. */
export function api(app: Express, s: { token: string; orgId?: string }) {
  const withAuth = (r: request.Test) => {
    r.set('Authorization', `Bearer ${s.token}`);
    if (s.orgId) r.set('X-Organization-Id', s.orgId);
    return r;
  };
  return {
    get: (url: string) => withAuth(request(app).get(url)),
    post: (url: string, body?: unknown) => withAuth(request(app).post(url)).send(body as object),
    put: (url: string, body?: unknown) => withAuth(request(app).put(url)).send(body as object),
    delete: (url: string) => withAuth(request(app).delete(url)),
  };
}

export function monitorBody(overrides: Record<string, unknown> = {}) {
  return {
    name: `API ${Math.random().toString(36).slice(2, 8)}`,
    url: 'https://api.example.com/health',
    httpMethod: 'GET',
    checkIntervalSeconds: 60,
    timeoutMs: 5000,
    maxResponseTimeMs: 2000,
    retryCount: 0,
    retryDelayMs: 0,
    failureThreshold: 3,
    recoveryThreshold: 2,
    degradedThreshold: 3,
    ...overrides,
  };
}
