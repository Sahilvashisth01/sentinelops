import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { api, createTestApp, PASSWORD, refreshCookieOf, registerUser, uniqueEmail, type TestApp } from '../support/app.js';
import { resetData } from '../support/db.js';
import { RawStomp, startApiNode, type ApiNode } from '../support/realtime.js';

/** Phase 9 hardening: access tokens die with their session, and one account cannot be brute forced. */
describe('access token revocation', () => {
  let t: TestApp;
  beforeAll(() => {
    t = createTestApp();
  });
  beforeEach(() => resetData(t.ctx.prisma));
  afterAll(() => t.close());

  const me = (token: string) => api(t.app, { token }).get('/api/auth/me');

  it('rejects the old access token right after a password change, and a new sign-in works immediately', async () => {
    const s = await registerUser(t.app);
    expect((await me(s.token)).status).toBe(200);
    const change = await api(t.app, s).post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-horse-43' });
    expect(change.status).toBe(204);
    expect((await me(s.token)).status).toBe(401);
    const login = await request(t.app).post('/api/auth/login').send({ email: s.email, password: 'another-horse-43' });
    expect(login.status).toBe(200);
    expect((await me(login.body.accessToken)).status).toBe(200);
  });

  it('rejects access tokens after logout; other devices recover by refreshing', async () => {
    const s = await registerUser(t.app);
    const other = await request(t.app).post('/api/auth/login').send({ email: s.email, password: PASSWORD });
    const otherCookie = refreshCookieOf(other.headers['set-cookie']);
    expect((await request(t.app).post('/api/auth/logout').set('Cookie', s.refreshCookie)).status).toBe(204);
    expect((await me(s.token)).status).toBe(401);
    expect((await me(other.body.accessToken)).status).toBe(401);
    const refreshed = await request(t.app).post('/api/auth/refresh').set('Cookie', otherCookie);
    expect(refreshed.status).toBe(200);
    expect((await me(refreshed.body.accessToken)).status).toBe(200);
    // The signed-out device's refresh token is gone for good.
    expect((await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie)).status).toBe(401);
  });

  it('rejects access tokens after a password reset', async () => {
    const s = await registerUser(t.app);
    const forgot = await request(t.app).post('/api/auth/forgot-password').send({ email: s.email });
    const reset = await request(t.app).post('/api/auth/reset-password').send({ token: forgot.body.devToken, password: 'reset-horse-44' });
    expect(reset.status).toBe(200);
    expect((await me(s.token)).status).toBe(401);
  });

  it('rejects access tokens of the token family when refresh-token reuse is detected', async () => {
    const s = await registerUser(t.app);
    const first = await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie);
    expect(first.status).toBe(200);
    expect((await me(first.body.accessToken)).status).toBe(200);
    const reuse = await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie);
    expect(reuse.status).toBe(401);
    expect((await me(first.body.accessToken)).status).toBe(401);
  });

  it('does not affect other users', async () => {
    const a = await registerUser(t.app);
    const b = await registerUser(t.app);
    await api(t.app, a).post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-horse-43' });
    expect((await me(b.token)).status).toBe(200);
  });
});

describe('per-account sign-in lock', () => {
  let t: TestApp;
  beforeAll(() => {
    // Own Redis database: rate-limit counters must not leak into other files' per-IP buckets.
    t = createTestApp({ REDIS_DB: '11', RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_AUTH: '1000', LOGIN_MAX_FAILURES: '3', LOGIN_LOCKOUT_SECONDS: '60' });
  });
  beforeEach(async () => {
    await resetData(t.ctx.prisma);
    const keys = await t.ctx.redis.keys('sentinel:auth:login-failures:*');
    if (keys.length) await t.ctx.redis.del(...keys);
  });
  afterAll(() => t.close());

  const login = (email: string, password: string) => request(t.app).post('/api/auth/login').send({ email, password });

  it('locks an account after repeated failures, even with the right password, then unlocks after the window', async () => {
    const s = await registerUser(t.app);
    for (let i = 0; i < 3; i++) expect((await login(s.email, 'wrong-password-1')).status).toBe(401);
    const locked = await login(s.email, PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.body).toMatchObject({ code: 'RATE_LIMITED', message: 'Too many failed sign-in attempts. Try again later.' });
    // Case variants hit the same counter.
    expect((await login(s.email.toUpperCase(), PASSWORD)).status).toBe(429);
    // Other accounts are unaffected.
    const other = await registerUser(t.app);
    expect((await login(other.email, PASSWORD)).status).toBe(200);
    // Window passes (simulated by expiring the key).
    for (const k of await t.ctx.redis.keys('sentinel:auth:login-failures:*')) await t.ctx.redis.expire(k, 0);
    expect((await login(s.email, PASSWORD)).status).toBe(200);
  });

  it('a successful sign-in clears earlier failures', async () => {
    const s = await registerUser(t.app);
    for (let i = 0; i < 2; i++) await login(s.email, 'wrong-password-1');
    expect((await login(s.email, PASSWORD)).status).toBe(200);
    for (let i = 0; i < 2; i++) await login(s.email, 'wrong-password-1');
    expect((await login(s.email, PASSWORD)).status).toBe(200);
  });

  it('answers the same for unknown accounts, so the lock does not reveal which e-mails exist', async () => {
    const ghost = uniqueEmail('ghost');
    for (let i = 0; i < 3; i++) expect((await login(ghost, 'wrong-password-1')).status).toBe(401);
    const res = await login(ghost, 'wrong-password-1');
    expect(res.status).toBe(429);
    expect(res.body.message).toBe('Too many failed sign-in attempts. Try again later.');
  });

  it('fails open when Redis is unavailable (per-IP limit and BCrypt still apply)', async () => {
    const s = await registerUser(t.app);
    const throttle = (t.modules.auth as unknown as { loginThrottle: { redis: { get: unknown; eval: unknown } } }).loginThrottle;
    const original = { get: throttle.redis.get, eval: throttle.redis.eval };
    const broken = () => Promise.reject(new Error('Connection is closed.'));
    Object.assign(throttle, { redis: Object.assign(Object.create(Object.getPrototypeOf(throttle.redis)), throttle.redis, { get: broken, eval: broken }) });
    try {
      expect((await login(s.email, PASSWORD)).status).toBe(200);
    } finally {
      Object.assign(throttle.redis, original);
    }
  });
});

describe('realtime sessions end when their access token is revoked', () => {
  let node: ApiNode;
  beforeAll(async () => {
    node = await startApiNode({}, { membershipRecheckMs: 300 });
  });
  beforeEach(() => resetData(node.ctx.prisma));
  afterAll(() => node.close());

  it('closes an open session after logout and refuses the old token on CONNECT', async () => {
    const s = await registerUser(node.app);
    const c = await RawStomp.connect(node.wsUrl, s.token);
    expect(c.connected).toBe(true);
    await c.subscribed(`/topic/org.${s.orgId}`);
    await request(node.app).post('/api/auth/logout').set('Cookie', s.refreshCookie);
    const err = await c.waitFor((f) => f.command === 'ERROR', 'ERROR after revocation', 5000);
    expect(err.headers.message).toBe('Session revoked');
    const again = await RawStomp.connect(node.wsUrl, s.token);
    const refused = await again.waitFor((f) => f.command === 'ERROR', 'ERROR on revoked CONNECT', 5000);
    expect(refused.headers.message).toBe('Invalid token');
    await again.waitClosed();
  });
});
