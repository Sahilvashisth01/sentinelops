import { pino, type Logger } from 'pino';
import { currentContext } from './context.js';

/**
 * Structured JSON logger. Every line carries the correlation id (and user/org when known) of the active
 * request or job, and sensitive values are redacted wherever they appear in logged objects.
 */
const REDACT_PATHS = [
  'password', '*.password', 'newPassword', '*.newPassword', 'currentPassword',
  'token', '*.token', 'refreshToken', '*.refreshToken', 'accessToken', '*.accessToken',
  'secret', '*.secret', 'authorization', '*.authorization', 'headers.authorization', 'headers.cookie',
  'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]', 'res.headers["set-cookie"]',
  'authSecret', '*.authSecret', 'webhookUrl', '*.webhookUrl', 'apiKey', '*.apiKey',
];

let root: Logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const children = new Map<string, Logger>();

export function initLogger(level: string, format: 'json' | 'pretty'): Logger {
  children.clear();
  root = pino({
    level,
    base: { app: 'sentinelops' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    formatters: { level: (label) => ({ level: label }) },
    mixin() {
      const ctx = currentContext();
      return ctx ? { correlationId: ctx.correlationId, userId: ctx.userId, orgId: ctx.orgId } : {};
    },
    ...(format === 'pretty' ? { transport: { target: 'pino-pretty', options: { singleLine: true } } } : {}),
  });
  return root;
}

/** Named child logger, resolved lazily so modules can grab one at import time. */
export function getLogger(name: string): Logger {
  return new Proxy({} as Logger, {
    get(_t, prop) {
      let child = children.get(name);
      if (!child) {
        child = root.child({ logger: name });
        children.set(name, child);
      }
      const value = Reflect.get(child, prop, child);
      return typeof value === 'function' ? value.bind(child) : value;
    },
  });
}
