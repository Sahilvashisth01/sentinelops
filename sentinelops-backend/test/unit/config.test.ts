import { describe, expect, it } from 'vitest';
import { loadConfig, parseDurationMs } from '../../src/config/env.js';

const PROD_SECRETS = { JWT_SECRET: 'p'.repeat(48), ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), OPS_PASSWORD: 'a-real-ops-password' };

describe('configuration', () => {
  it('applies the same defaults as the former application.yml', () => {
    const c = loadConfig({});
    expect(c.port).toBe(8080);
    expect(c.role).toBe('all');
    expect(c.runsApi && c.runsWorker).toBe(true);
    expect(c.security.accessTokenTtlMs).toBe(15 * 60_000);
    expect(c.security.refreshTokenTtlMs).toBe(14 * 86_400_000);
    expect(c.ssrf.allowedPorts).toEqual([80, 443, 8080, 8443]);
    expect(c.ssrf.blockedHosts).toContain('metadata.google.internal');
    expect(c.monitoring.maxConcurrentChecks).toBe(32);
    expect(c.monitoring.maxResponseBytes).toBe(1_048_576);
    expect(c.rateLimit).toEqual({ enabled: true, authPerMinute: 20, apiPerMinute: 600, testCheckPerMinute: 20 });
    expect(c.circuitBreaker).toEqual({ failureThreshold: 5, openDurationMs: 30_000, halfOpenMaxCalls: 1 });
  });

  it('derives process roles', () => {
    const api = loadConfig({ SENTINELOPS_ROLE: 'api' });
    expect([api.runsApi, api.runsWorker]).toEqual([true, false]);
    const worker = loadConfig({ SENTINELOPS_ROLE: 'worker' });
    expect([worker.runsApi, worker.runsWorker]).toEqual([false, true]);
  });

  it('parses lists, booleans and treats empty values as unset', () => {
    const c = loadConfig({
      SSRF_ALLOWED_PORTS: '80, 9090',
      SSRF_ALLOWED_HOSTS: 'Demo-API, ',
      RATE_LIMIT_ENABLED: 'false',
      SMTP_PORT: '',
      REDIS_PASSWORD: '',
    });
    expect(c.ssrf.allowedPorts).toEqual([80, 9090]);
    expect(c.ssrf.allowedHosts).toEqual(['demo-api']);
    expect(c.rateLimit.enabled).toBe(false);
    expect(c.mail.port).toBe(1025);
    expect(c.redis.password).toBeUndefined();
  });

  it('exposes dev tokens by default only outside production', () => {
    expect(loadConfig({}).security.exposeDevTokens).toBe(true);
    expect(loadConfig({ NODE_ENV: 'production', ...PROD_SECRETS }).security.exposeDevTokens).toBe(false);
    // Phase 9: production refuses to start with dev tokens on (they would expose password-reset tokens).
    expect(() => loadConfig({ NODE_ENV: 'production', EXPOSE_DEV_TOKENS: 'true', ...PROD_SECRETS })).toThrow(/EXPOSE_DEV_TOKENS must not be enabled in production/);
    expect(loadConfig({ NODE_ENV: 'production', EXPOSE_DEV_TOKENS: 'false', ...PROD_SECRETS }).security.exposeDevTokens).toBe(false);
    expect(loadConfig({ EXPOSE_DEV_TOKENS: 'false' }).security.exposeDevTokens).toBe(false);
  });

  it('rejects invalid configuration with a readable message', () => {
    expect(() => loadConfig({ SENTINELOPS_ROLE: 'both' })).toThrow(/SENTINELOPS_ROLE/);
    expect(() => loadConfig({ JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ SSRF_ALLOWED_PORTS: '80,abc' })).toThrow(/SSRF_ALLOWED_PORTS/);
    expect(() => loadConfig({ SSRF_ALLOWED_PORTS: '70000' })).toThrow(/SSRF_ALLOWED_PORTS/);
    expect(() => loadConfig({ JWT_ACCESS_TTL: 'forever' })).toThrow(/Invalid duration/);
  });

  it('parses Spring-style and ISO-8601 durations', () => {
    expect(parseDurationMs('500ms')).toBe(500);
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('15m')).toBe(900_000);
    expect(parseDurationMs('2h')).toBe(7_200_000);
    expect(parseDurationMs('14d')).toBe(1_209_600_000);
    expect(parseDurationMs('PT15M')).toBe(900_000);
    expect(parseDurationMs('P1DT1H')).toBe(90_000_000);
    expect(parseDurationMs('1500')).toBe(1500);
    expect(() => parseDurationMs('P')).toThrow();
  });
});

describe('production safety', () => {
  it('refuses to start production with the public development secrets', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/JWT_SECRET, ENCRYPTION_KEY, OPS_PASSWORD must be set to non-default values in production/);
    expect(() => loadConfig({ NODE_ENV: 'production', ...PROD_SECRETS, OPS_PASSWORD: 'ops-dev-password' })).toThrow(/OPS_PASSWORD/);
    expect(loadConfig({ NODE_ENV: 'production', ...PROD_SECRETS }).env).toBe('production');
    expect(loadConfig({}).env).toBe('development'); // development keeps working with defaults
  });

  it('configures the per-account sign-in lock', () => {
    expect(loadConfig({}).security).toMatchObject({ loginMaxFailures: 10, loginLockoutSeconds: 900 });
    expect(loadConfig({ LOGIN_MAX_FAILURES: '0' }).security.loginMaxFailures).toBe(0);
    expect(() => loadConfig({ LOGIN_LOCKOUT_SECONDS: '5' })).toThrow(/LOGIN_LOCKOUT_SECONDS/);
  });

  it('requires a 32-byte encryption key', () => {
    expect(() => loadConfig({ ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') })).toThrow(/ENCRYPTION_KEY must be 32 bytes/);
  });
});
