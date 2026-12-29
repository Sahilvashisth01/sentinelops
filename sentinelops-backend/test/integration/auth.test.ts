import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PasswordHasher } from '../../src/auth/passwords.js';
import { api, createTestApp, PASSWORD, refreshCookieOf, registerUser, TEST_JWT_SECRET, uniqueEmail, type TestApp } from '../support/app.js';
import { resetData } from '../support/db.js';

/** Produced by the former Java implementation (Spring BCryptPasswordEncoder(12)) for "JavaHashed-Pass123". */
const JAVA_BCRYPT_HASH = '$2a$12$DqNDiJrPEcOVoV42LbEv4OsTigoR3GtkX6.lQ3iBB1If9hgg6YybW';
/** Access token issued by the former Java implementation (jjwt, HS256, same secret), valid until 2035. */
const JAVA_JWT =
  'eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJzZW50aW5lbG9wcyIsInN1YiI6IjNmMWMyZDRlLTVhNmItNGM3ZC04ZTlmLTBhMWIyYzNkNGU1ZiIsImVtYWlsIjoiamF2YUBleGFtcGxlLmNvbSIsInR5cCI6ImFjY2VzcyIsImp0aSI6ImI4ZDE3Y2YzLTZkMmMtNDBmNS1iMjM4LWIzYWZmYzg1YTk4YiIsImlhdCI6MTc2NzIyNTYwMCwiZXhwIjoyMDgyNTg1NjAwfQ.DY_8yCTg0TF2wQ3sbql0IdQCShCS2jjk7OXtnPHvUuk';
const JAVA_JWT_SUBJECT = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

describe('authentication', () => {
  let t: TestApp;

  beforeAll(() => {
    t = createTestApp();
  });
  beforeEach(async () => {
    await resetData(t.ctx.prisma);
    t.mail.sent.length = 0;
  });
  afterAll(() => t.close());

  it('registers with a hashed password, an org, a refresh cookie and a working access token', async () => {
    const email = uniqueEmail('reg');
    const res = await request(t.app)
      .post('/api/auth/register')
      .send({ email: email.toUpperCase(), password: PASSWORD, fullName: '  Ada Lovelace ', organizationName: 'Analytical Engines' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ expiresIn: 900, user: { email, fullName: 'Ada Lovelace', emailVerified: false, theme: 'dark' } });
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(res.body.defaultOrganizationId).toMatch(/^[0-9a-f-]{36}$/);

    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('so_refresh='))!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/api/auth');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toMatch(/Max-Age=1209600/);

    const claims = jwt.decode(res.body.accessToken, { complete: true })!;
    expect(claims.header.alg).toBe('HS256');
    expect(claims.payload).toMatchObject({ iss: 'sentinelops', sub: res.body.user.id, email, typ: 'access' });

    const user = await t.ctx.prisma.user.findUniqueOrThrow({ where: { id: res.body.user.id } });
    expect(user.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(user.passwordHash).not.toContain(PASSWORD);

    const me = await api(t.app, { token: res.body.accessToken }).get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.email).toBe(email);

    const orgs = await api(t.app, { token: res.body.accessToken }).get('/api/organizations');
    expect(orgs.body).toEqual([expect.objectContaining({ name: 'Analytical Engines', slug: 'analytical-engines', role: 'ADMIN', checkRetentionDays: 30 })]);

    // Verification e-mail went out with a link (token never logged), and the audit trail recorded the registration.
    expect(t.mail.sent).toHaveLength(1);
    expect(t.mail.sent[0]!.text).toMatch(/^Confirm your e-mail address: http:\/\/app\.test\/verify-email\?token=/);
    const audit = await t.ctx.prisma.auditLog.findMany({ where: { actorId: res.body.user.id }, orderBy: { id: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['ORGANIZATION_CREATED', 'USER_REGISTERED']);
  });

  it('rejects duplicates (case-insensitive) and invalid input with the Bean Validation contract', async () => {
    const s = await registerUser(t.app);
    const dup = await request(t.app).post('/api/auth/register').send({ email: s.email.toUpperCase(), password: PASSWORD, fullName: 'X' });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ status: 409, code: 'CONFLICT', message: 'An account with this e-mail already exists', path: '/api/auth/register' });

    const bad = await request(t.app).post('/api/auth/register').send({ email: 'not-an-email', password: 'short', fullName: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('VALIDATION_FAILED');
    expect(bad.body.message).toBe('Request validation failed');
    expect(bad.body.correlationId).toBe(bad.headers['x-correlation-id']);
    expect(bad.body.errors).toEqual(
      expect.arrayContaining([
        { field: 'email', message: 'must be a well-formed email address' },
        { field: 'password', message: 'must be 10-128 characters and contain letters and digits' },
        { field: 'fullName', message: 'must not be blank' },
      ]),
    );

    const missing = await request(t.app).post('/api/auth/register').send({});
    expect(missing.status).toBe(400);
    expect(missing.body.errors).toEqual(expect.arrayContaining([{ field: 'email', message: 'must not be blank' }]));

    const malformed = await request(t.app).post('/api/auth/login').set('Content-Type', 'application/json').send('{"email":');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ code: 'BAD_REQUEST', message: 'Malformed request' });

    const wrongType = await request(t.app).post('/api/auth/login').send({ email: { $ne: null }, password: PASSWORD });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.message).toBe('Malformed request');
  });

  it('logs in, rejects wrong passwords and unknown accounts identically, and audits failures', async () => {
    const s = await registerUser(t.app);
    const wrong = await request(t.app).post('/api/auth/login').send({ email: s.email, password: 'WrongPassword1' });
    const unknown = await request(t.app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'WrongPassword1' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.message).toBe('Invalid e-mail or password');
    expect(unknown.body.message).toBe(wrong.body.message);

    const ok = await request(t.app).post('/api/auth/login').send({ email: s.email.toUpperCase(), password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body.defaultOrganizationId).toBe(s.orgId);
    const user = await t.ctx.prisma.user.findUniqueOrThrow({ where: { id: s.userId } });
    expect(user.lastLoginAt).not.toBeNull();
    const actions = (await t.ctx.prisma.auditLog.findMany({ where: { actorId: s.userId } })).map((a) => a.action);
    expect(actions).toContain('LOGIN_FAILED');
    expect(actions).toContain('USER_LOGIN');
  });

  it('accepts password hashes written by the former Java implementation', async () => {
    const email = uniqueEmail('java');
    await t.ctx.prisma.user.create({ data: { email, passwordHash: JAVA_BCRYPT_HASH, fullName: 'Java User' } });
    expect((await request(t.app).post('/api/auth/login').send({ email, password: 'JavaHashed-Pass123' })).status).toBe(200);
    expect((await request(t.app).post('/api/auth/login').send({ email, password: 'JavaHashed-Pass124' })).status).toBe(401);
  });

  it('uses BCrypt cost 12 in production configuration', async () => {
    const hash = await new PasswordHasher().hash('Production-Pass1');
    expect(hash).toMatch(/^\$2b\$12\$/);
  });

  it('rotates refresh tokens and revokes the whole family on reuse (revocation survives the 401)', async () => {
    const s = await registerUser(t.app);
    const first = await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie);
    expect(first.status).toBe(200);
    expect(first.body.accessToken).toBeTruthy();
    const rotated = refreshCookieOf(first.headers['set-cookie']);
    expect(rotated).not.toBe(s.refreshCookie);

    // Body-based refresh works too (non-browser clients).
    const viaBody = await request(t.app).post('/api/auth/refresh').send({ refreshToken: rotated.split('=')[1] });
    expect(viaBody.status).toBe(200);
    const third = refreshCookieOf(viaBody.headers['set-cookie']);

    // Replaying an already rotated token = theft: rejected, and every token of the family is revoked.
    const replay = await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie);
    expect(replay.status).toBe(401);
    expect(replay.body.message).toBe('Refresh token reuse detected; please sign in again');
    expect((await request(t.app).post('/api/auth/refresh').set('Cookie', third)).status).toBe(401);
    const live = await t.ctx.prisma.refreshToken.count({ where: { userId: s.userId, revokedAt: null } });
    expect(live).toBe(0);
    const reuse = await t.ctx.prisma.auditLog.count({ where: { actorId: s.userId, action: 'REFRESH_TOKEN_REUSE' } });
    // Both replays (the rotated token and the already-revoked `third`) are reuse events, as in Java.
    expect(reuse).toBe(2);

    expect((await request(t.app).post('/api/auth/refresh')).body.message).toBe('Missing refresh token');
    expect((await request(t.app).post('/api/auth/refresh').set('Cookie', 'so_refresh=garbage')).body.message).toBe('Invalid refresh token');
  });

  it('rejects expired refresh tokens', async () => {
    const s = await registerUser(t.app);
    await t.ctx.prisma.refreshToken.updateMany({ where: { userId: s.userId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie);
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Refresh token expired');
  });

  it('only one of two concurrent refreshes with the same token succeeds', async () => {
    const s = await registerUser(t.app);
    const results = await Promise.all([1, 2, 3].map(() => request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401]);
  });

  it('logout revokes the refresh token family and clears the cookie', async () => {
    const s = await registerUser(t.app);
    const out = await request(t.app).post('/api/auth/logout').set('Cookie', s.refreshCookie);
    expect(out.status).toBe(204);
    const cleared = ([] as string[]).concat(out.headers['set-cookie'] ?? []).find((c) => c.startsWith('so_refresh='))!;
    expect(cleared).toMatch(/^so_refresh=;/);
    expect(cleared).toMatch(/Max-Age=0/);
    expect((await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie)).status).toBe(401);
    expect((await request(t.app).post('/api/auth/logout')).status).toBe(204); // idempotent without a token
  });

  it('rejects missing, malformed, tampered, expired, forged and non-access tokens', async () => {
    const s = await registerUser(t.app);
    const unauth = await request(t.app).get('/api/monitors');
    expect(unauth.status).toBe(401);
    expect(unauth.body).toEqual({ status: 401, code: 'UNAUTHORIZED', message: 'Authentication required' });
    const status = async (token: string) => (await request(t.app).get('/api/auth/me').set('Authorization', `Bearer ${token}`)).status;
    expect(await status('not-a-jwt')).toBe(401);
    expect(await status(`${s.token.slice(0, -3)}abc`)).toBe(401);
    const now = Math.floor(Date.now() / 1000);
    const base = { iss: 'sentinelops', sub: s.userId, email: s.email, typ: 'access' };
    expect(await status(jwt.sign({ ...base, iat: now - 3600, exp: now - 60 }, TEST_JWT_SECRET))).toBe(401);
    expect(await status(jwt.sign({ ...base, exp: now + 600 }, 'another-secret-another-secret-another-secret!!'))).toBe(401);
    expect(await status(jwt.sign({ ...base, typ: 'refresh', exp: now + 600 }, TEST_JWT_SECRET))).toBe(401);
    expect(await status(jwt.sign({ ...base, iss: 'evil', exp: now + 600 }, TEST_JWT_SECRET))).toBe(401);
    expect(await status(jwt.sign({ ...base, exp: now + 600 }, TEST_JWT_SECRET, { algorithm: 'HS512' }))).toBe(401);
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ ...base, exp: now + 600 })).toString('base64url')}.`;
    expect(await status(none)).toBe(401);
    expect(await status(jwt.sign({ ...base, exp: now + 600 }, TEST_JWT_SECRET))).toBe(200);
  });

  it('accepts access tokens issued by the former Java implementation (same secret, same claims)', async () => {
    const res = await request(t.app).get('/api/auth/me').set('Authorization', `Bearer ${JAVA_JWT}`);
    // Authenticated as the token subject; that user does not exist in this database.
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('User not found');
    expect(t.modules.jwt.parse(JAVA_JWT)).toEqual({ userId: JAVA_JWT_SUBJECT, email: 'java@example.com' });
  });

  it('runs the password reset flow; the token is single use and old sessions are revoked', async () => {
    const s = await registerUser(t.app);
    const forgot = await request(t.app).post('/api/auth/forgot-password').send({ email: s.email });
    expect(forgot.status).toBe(200);
    expect(forgot.body.message).toBe('If an account exists for this e-mail, a reset link has been sent');
    const token = forgot.body.devToken as string;
    expect(t.mail.sent.at(-1)!.text).toContain(`/reset-password?token=${token}`);

    const unknown = await request(t.app).post('/api/auth/forgot-password').send({ email: 'nobody@example.com' });
    expect(unknown.status).toBe(200);
    expect(unknown.body).toEqual({ message: forgot.body.message });

    expect((await request(t.app).post('/api/auth/reset-password').send({ token, password: 'BrandNewPass99' })).body).toEqual({
      message: 'Password updated. Please sign in.',
    });
    const again = await request(t.app).post('/api/auth/reset-password').send({ token, password: 'AnotherPass99' });
    expect(again.status).toBe(400);
    expect(again.body.message).toBe('Invalid or expired reset token');
    expect((await request(t.app).post('/api/auth/login').send({ email: s.email, password: PASSWORD })).status).toBe(401);
    expect((await request(t.app).post('/api/auth/login').send({ email: s.email, password: 'BrandNewPass99' })).status).toBe(200);
    expect((await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie)).status).toBe(401);
  });

  it('rejects expired reset tokens', async () => {
    const s = await registerUser(t.app);
    const token = (await request(t.app).post('/api/auth/forgot-password').send({ email: s.email })).body.devToken;
    await t.ctx.prisma.user.update({ where: { id: s.userId }, data: { passwordResetExpiresAt: new Date(Date.now() - 1000) } });
    expect((await request(t.app).post('/api/auth/reset-password').send({ token, password: 'BrandNewPass99' })).status).toBe(400);
  });

  it('verifies e-mail addresses and resends verification', async () => {
    const s = await registerUser(t.app);
    const resend = await api(t.app, s).post('/api/auth/resend-verification');
    expect(resend.body.message).toBe('Verification e-mail sent');
    const bad = await request(t.app).post('/api/auth/verify-email').send({ token: 'nope' });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe('Invalid verification token');
    expect((await request(t.app).post('/api/auth/verify-email').send({ token: resend.body.devToken })).body).toEqual({ message: 'E-mail verified' });
    expect((await api(t.app, s).get('/api/auth/me')).body.emailVerified).toBe(true);
    expect((await api(t.app, s).post('/api/auth/resend-verification')).body).toEqual({ message: 'E-mail already verified' });
  });

  it('updates the profile and changes the password (revoking sessions)', async () => {
    const s = await registerUser(t.app);
    const upd = await api(t.app, s).put('/api/auth/me', { fullName: ' Grace Hopper ', theme: 'light', notifyEmail: false });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ fullName: 'Grace Hopper', theme: 'light', notifyEmail: false, notifyInApp: true });
    const badTheme = await api(t.app, s).put('/api/auth/me', { fullName: 'x', theme: 'neon' });
    expect(badTheme.body.errors).toEqual([{ field: 'theme', message: 'must match "^(dark|light|system)$"' }]);

    const wrong = await api(t.app, s).post('/api/auth/change-password', { currentPassword: 'nope', newPassword: 'NewPassword123' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toBe('Current password is incorrect');
    expect((await api(t.app, s).post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'NewPassword123' })).status).toBe(204);
    expect((await request(t.app).post('/api/auth/refresh').set('Cookie', s.refreshCookie)).status).toBe(401);
    expect((await request(t.app).post('/api/auth/login').send({ email: s.email, password: 'NewPassword123' })).status).toBe(200);
  });

  it('keeps operational endpoints behind the ops credentials, not user tokens', async () => {
    const s = await registerUser(t.app);
    expect((await request(t.app).get('/actuator/health')).status).toBe(200);
    expect((await request(t.app).get('/actuator/prometheus')).status).toBe(401);
    expect((await request(t.app).get('/actuator/metrics').set('Authorization', `Bearer ${s.token}`)).status).toBe(401);
    expect((await request(t.app).get('/actuator/metrics').auth('ops', 'it-ops-pass')).status).toBe(200);
  });

  it('denies unknown non-API paths (401 anonymous, 403 authenticated) and 404s unknown API paths', async () => {
    const s = await registerUser(t.app);
    expect((await request(t.app).get('/internal/secret')).status).toBe(401);
    expect((await request(t.app).get('/internal/secret').set('Authorization', `Bearer ${s.token}`)).status).toBe(403);
    const nf = await api(t.app, s).get('/api/does-not-exist');
    expect(nf.status).toBe(404);
    expect(nf.body).toMatchObject({ code: 'NOT_FOUND', message: 'Resource not found' });
  });
});

describe('rate limiting', () => {
  let t: TestApp;
  beforeAll(() => {
    t = createTestApp({ RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_AUTH: '5', RATE_LIMIT_API: '1000' });
  });
  afterAll(() => t.close());

  it('limits authentication endpoints per client IP with 429 + Retry-After', async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    const statuses: number[] = [];
    let retryAfter: string | undefined;
    for (let i = 0; i < 8; i++) {
      const res = await request(t.app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ email: 'rl@example.com', password: 'Whatever12345' });
      statuses.push(res.status);
      if (res.status === 429) {
        retryAfter = res.headers['retry-after'];
        expect(res.body).toEqual({ status: 429, code: 'RATE_LIMITED', message: 'Too many requests, slow down' });
      }
    }
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    expect(retryAfter).toBe('60');
    // Another client is unaffected.
    const other = await request(t.app).post('/api/auth/login').set('X-Forwarded-For', '198.51.100.9').send({ email: 'rl@example.com', password: 'x' });
    expect(other.status).not.toBe(429);
  });

  it('fails open when Redis is unavailable', async () => {
    const dead = new (await import('ioredis')).Redis({ host: '127.0.0.1', port: 1, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, enableOfflineQueue: false });
    dead.on('error', () => {});
    const limiter = new (await import('../../src/security/rateLimiter.js')).RateLimiter(dead);
    expect(await limiter.tryAcquire('x', 1, 60)).toBe(true);
    dead.disconnect();
  });
});
