import { z } from 'zod';

/**
 * Typed application configuration, parsed once from environment variables.
 * Mirrors the `sentinelops.*` properties of the former Spring Boot application.yml (same variable names
 * and defaults), so existing .env files and Compose definitions keep working.
 */

const csv = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((s) =>
      s
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean),
    );

const csvInts = (fallback: string) =>
  csv(fallback).pipe(z.array(z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(65535))));

const bool = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default(fallback ? 'true' : 'false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes');

const int = (fallback: number, min = 0) => z.coerce.number().int().min(min).default(fallback);

/** Parses Spring-style durations ("15m", "14d", "30s", "500ms", "PT15M") or bare milliseconds. */
export function parseDurationMs(value: string): number {
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v);
  const simple = /^(\d+)\s*(ms|s|m|h|d)$/i.exec(v);
  if (simple) {
    const n = Number(simple[1]);
    const unit = simple[2]!.toLowerCase();
    const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as 'ms' | 's' | 'm' | 'h' | 'd'];
    return n * factor;
  }
  const iso = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(v);
  if (iso && v.length > 1) {
    const [, d, h, m, s] = iso;
    return (Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(m ?? 0) * 60 + Number(s ?? 0)) * 1000;
  }
  throw new Error(`Invalid duration: ${value}`);
}

const duration = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((s, ctx) => {
      try {
        return parseDurationMs(s);
      } catch (e) {
        ctx.addIssue({ code: 'custom', message: (e as Error).message });
        return z.NEVER;
      }
    });

const DEV_DEFAULTS = {
  jwtSecret: 'dev-only-change-me-dev-only-change-me-dev-only-change-me-0123456789',
  encryptionKey: 'ZGV2LW9ubHktZW5jcnlwdGlvbi1rZXktMzItYnl0ZXM=',
  opsPassword: 'ops-dev-password',
};

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  SERVER_PORT: int(8080, 1),
  SENTINELOPS_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  SENTINELOPS_REGION: z.string().min(1).max(40).default('default'),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:5173'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  LOG_FORMAT: z.enum(['json', 'pretty']).default('json'),

  DATABASE_URL: z.string().default('postgresql://sentinelops:sentinelops@localhost:5432/sentinelops'),
  DB_POOL_SIZE: int(20, 1),

  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: int(6379, 1),
  REDIS_PASSWORD: z.string().default(''),
  REDIS_DB: int(0),

  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORT: int(1025, 1),
  SMTP_USERNAME: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  SMTP_AUTH: bool(false),
  SMTP_STARTTLS: bool(false),
  MAIL_FROM: z.string().default('alerts@sentinelops.local'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 bytes')
    .default(DEV_DEFAULTS.jwtSecret),
  JWT_ACCESS_TTL: duration('15m'),
  JWT_REFRESH_TTL: duration('14d'),
  ENCRYPTION_KEY: z.string().default(DEV_DEFAULTS.encryptionKey),
  CORS_ALLOWED_ORIGINS: csv('http://localhost:5173,http://localhost:3000'),
  OPS_USERNAME: z.string().min(1).default('ops'),
  OPS_PASSWORD: z.string().min(1).default(DEV_DEFAULTS.opsPassword),
  // Unset => enabled outside production (same as the former dev/prod profile split).
  EXPOSE_DEV_TOKENS: z.enum(['true', 'false', '1', '0', 'yes', 'no']).optional(),
  SWAGGER_ENABLED: bool(true),

  RATE_LIMIT_ENABLED: bool(true),
  RATE_LIMIT_AUTH: int(20, 1),
  RATE_LIMIT_API: int(600, 1),
  RATE_LIMIT_TEST_CHECK: int(20, 1),

  SSRF_ALLOWED_PORTS: csvInts('80,443,8080,8443'),
  SSRF_ALLOWED_HOSTS: csv(''),
  SSRF_BLOCKED_HOSTS: csv('metadata.google.internal,metadata,instance-data,postgres,redis,backend,worker,frontend,nginx'),
  SSRF_MAX_REDIRECTS: int(5),

  MAX_CONCURRENT_CHECKS: int(32, 1),
  MAX_CONCURRENT_PER_HOST: int(4, 1),
  MAX_RESPONSE_BYTES: int(1_048_576, 1024),
  CONNECT_TIMEOUT_MS: int(5000, 100),
  SCHEDULER_TICK_MS: int(1000, 100),
  DISPATCH_BATCH_SIZE: int(200, 1),
  JOB_LEASE_SECONDS: int(60, 5),
  FLAPPING_WINDOW: int(10, 2),
  FLAPPING_TRANSITIONS: int(4, 1),

  ROLLUP_INTERVAL_MS: int(60_000, 1000),
  CLEANUP_INTERVAL_MS: int(3_600_000, 1000),
  NOTIFICATION_POLL_INTERVAL_MS: int(2000, 100),

  CB_FAILURE_THRESHOLD: int(5, 1),
  CB_OPEN_DURATION: duration('30s'),
  CB_HALF_OPEN_MAX_CALLS: int(1, 1),

  WS_HEARTBEAT_MS: int(10_000, 1000),
  WS_MAX_SESSIONS_PER_USER: int(20, 1),
  RATE_LIMIT_WS_CONNECT: int(60, 1),
  // Per-account failed sign-ins before the account is temporarily locked (0 disables), and the lock window.
  LOGIN_MAX_FAILURES: int(10, 0),
  LOGIN_LOCKOUT_SECONDS: int(900, 60),
  // Seconds check-history aggregates (uptime/latency over named ranges) are cached in Redis; 0 disables.
  ANALYTICS_CACHE_SECONDS: int(15, 0),
  // Recovery executions one worker runs at once (bulkhead; Java default 4).
  RECOVERY_MAX_CONCURRENT: int(4, 1),
  WS_MEMBERSHIP_RECHECK_MS: int(60_000, 1000),
  REALTIME_REPLAY_LIMIT: int(10_000, 100),

  SHUTDOWN_TIMEOUT_MS: int(30_000, 1000),
  // Express 'trust proxy' setting: which hops may set X-Forwarded-For (the Nginx container sits on a private network).
  TRUST_PROXY: z.string().default('loopback, linklocal, uniquelocal'),
});

export type Env = z.infer<typeof EnvSchema>;

export interface AppConfig {
  env: Env['NODE_ENV'];
  port: number;
  role: Env['SENTINELOPS_ROLE'];
  region: string;
  publicBaseUrl: string;
  log: { level: Env['LOG_LEVEL']; format: Env['LOG_FORMAT'] };
  database: { url: string; poolSize: number };
  redis: { host: string; port: number; password?: string; db: number };
  mail: { host: string; port: number; username: string; password: string; auth: boolean; startTls: boolean; from: string };
  security: {
    jwtSecret: string;
    accessTokenTtlMs: number;
    refreshTokenTtlMs: number;
    encryptionKey: string;
    corsAllowedOrigins: string[];
    opsUsername: string;
    opsPassword: string;
    exposeDevTokens: boolean;
    swaggerEnabled: boolean;
    loginMaxFailures: number;
    loginLockoutSeconds: number;
  };
  rateLimit: { enabled: boolean; authPerMinute: number; apiPerMinute: number; testCheckPerMinute: number };
  ssrf: { allowedPorts: number[]; allowedHosts: string[]; blockedHosts: string[]; maxRedirects: number };
  monitoring: {
    maxConcurrentChecks: number;
    maxConcurrentPerHost: number;
    maxResponseBytes: number;
    connectTimeoutMs: number;
    schedulerTickMs: number;
    dispatchBatchSize: number;
    jobLeaseSeconds: number;
    flappingWindow: number;
    flappingTransitions: number;
  };
  retention: { rollupIntervalMs: number; cleanupIntervalMs: number };
  analyticsCacheSeconds: number;
  recoveryMaxConcurrent: number;
  notifications: { fromAddress: string; pollIntervalMs: number };
  circuitBreaker: { failureThreshold: number; openDurationMs: number; halfOpenMaxCalls: number };
  realtime: { heartbeatMs: number; maxSessionsPerUser: number; membershipRecheckMs: number; replayLimit: number; connectsPerMinute: number };
  shutdownTimeoutMs: number;
  trustProxy: string;
  runsApi: boolean;
  runsWorker: boolean;
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  // Treat empty strings as "unset" so `FOO=` in an env file falls back to the default (Spring semantics).
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }
  const e = parsed.data;
  if (e.NODE_ENV === 'production') {
    // Development defaults are public (they are in the repository): refuse to run production with them.
    const insecure = [
      ['JWT_SECRET', DEV_DEFAULTS.jwtSecret, e.JWT_SECRET],
      ['ENCRYPTION_KEY', DEV_DEFAULTS.encryptionKey, e.ENCRYPTION_KEY],
      ['OPS_PASSWORD', DEV_DEFAULTS.opsPassword, e.OPS_PASSWORD],
    ].filter(([, dev, actual]) => dev === actual).map(([name]) => name);
    if (insecure.length) throw new Error(`Invalid configuration: ${insecure.join(', ')} must be set to non-default values in production`);
    // Dev tokens put password-reset and invitation tokens in API responses: account takeover in production.
    if (e.EXPOSE_DEV_TOKENS !== undefined && ['true', '1', 'yes'].includes(e.EXPOSE_DEV_TOKENS)) {
      throw new Error('Invalid configuration: EXPOSE_DEV_TOKENS must not be enabled in production');
    }
  }
  if (Buffer.from(e.ENCRYPTION_KEY, 'base64').length !== 32) throw new Error('Invalid configuration: ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return {
    env: e.NODE_ENV,
    port: e.SERVER_PORT,
    role: e.SENTINELOPS_ROLE,
    region: e.SENTINELOPS_REGION,
    publicBaseUrl: e.PUBLIC_BASE_URL.replace(/\/+$/, ''),
    log: { level: e.LOG_LEVEL, format: e.LOG_FORMAT },
    database: { url: e.DATABASE_URL, poolSize: e.DB_POOL_SIZE },
    redis: { host: e.REDIS_HOST, port: e.REDIS_PORT, password: e.REDIS_PASSWORD || undefined, db: e.REDIS_DB },
    mail: {
      host: e.SMTP_HOST,
      port: e.SMTP_PORT,
      username: e.SMTP_USERNAME,
      password: e.SMTP_PASSWORD,
      auth: e.SMTP_AUTH,
      startTls: e.SMTP_STARTTLS,
      from: e.MAIL_FROM,
    },
    security: {
      jwtSecret: e.JWT_SECRET,
      accessTokenTtlMs: e.JWT_ACCESS_TTL,
      refreshTokenTtlMs: e.JWT_REFRESH_TTL,
      encryptionKey: e.ENCRYPTION_KEY,
      corsAllowedOrigins: e.CORS_ALLOWED_ORIGINS,
      opsUsername: e.OPS_USERNAME,
      opsPassword: e.OPS_PASSWORD,
      exposeDevTokens:
        e.EXPOSE_DEV_TOKENS === undefined
          ? e.NODE_ENV !== 'production'
          : ['true', '1', 'yes'].includes(e.EXPOSE_DEV_TOKENS),
      swaggerEnabled: e.SWAGGER_ENABLED,
      loginMaxFailures: e.LOGIN_MAX_FAILURES,
      loginLockoutSeconds: e.LOGIN_LOCKOUT_SECONDS,
    },
    rateLimit: {
      enabled: e.RATE_LIMIT_ENABLED,
      authPerMinute: e.RATE_LIMIT_AUTH,
      apiPerMinute: e.RATE_LIMIT_API,
      testCheckPerMinute: e.RATE_LIMIT_TEST_CHECK,
    },
    ssrf: {
      allowedPorts: e.SSRF_ALLOWED_PORTS,
      allowedHosts: e.SSRF_ALLOWED_HOSTS.map((h) => h.toLowerCase()),
      blockedHosts: e.SSRF_BLOCKED_HOSTS.map((h) => h.toLowerCase()),
      maxRedirects: e.SSRF_MAX_REDIRECTS,
    },
    monitoring: {
      maxConcurrentChecks: e.MAX_CONCURRENT_CHECKS,
      maxConcurrentPerHost: e.MAX_CONCURRENT_PER_HOST,
      maxResponseBytes: e.MAX_RESPONSE_BYTES,
      connectTimeoutMs: e.CONNECT_TIMEOUT_MS,
      schedulerTickMs: e.SCHEDULER_TICK_MS,
      dispatchBatchSize: e.DISPATCH_BATCH_SIZE,
      jobLeaseSeconds: e.JOB_LEASE_SECONDS,
      flappingWindow: e.FLAPPING_WINDOW,
      flappingTransitions: e.FLAPPING_TRANSITIONS,
    },
    retention: { rollupIntervalMs: e.ROLLUP_INTERVAL_MS, cleanupIntervalMs: e.CLEANUP_INTERVAL_MS },
    analyticsCacheSeconds: e.ANALYTICS_CACHE_SECONDS,
    recoveryMaxConcurrent: e.RECOVERY_MAX_CONCURRENT,
    notifications: { fromAddress: e.MAIL_FROM, pollIntervalMs: e.NOTIFICATION_POLL_INTERVAL_MS },
    circuitBreaker: {
      failureThreshold: e.CB_FAILURE_THRESHOLD,
      openDurationMs: e.CB_OPEN_DURATION,
      halfOpenMaxCalls: e.CB_HALF_OPEN_MAX_CALLS,
    },
    realtime: {
      heartbeatMs: e.WS_HEARTBEAT_MS,
      maxSessionsPerUser: e.WS_MAX_SESSIONS_PER_USER,
      membershipRecheckMs: e.WS_MEMBERSHIP_RECHECK_MS,
      replayLimit: e.REALTIME_REPLAY_LIMIT,
      connectsPerMinute: e.RATE_LIMIT_WS_CONNECT,
    },
    shutdownTimeoutMs: e.SHUTDOWN_TIMEOUT_MS,
    trustProxy: e.TRUST_PROXY,
    runsApi: e.SENTINELOPS_ROLE === 'all' || e.SENTINELOPS_ROLE === 'api',
    runsWorker: e.SENTINELOPS_ROLE === 'all' || e.SENTINELOPS_ROLE === 'worker',
  };
}
