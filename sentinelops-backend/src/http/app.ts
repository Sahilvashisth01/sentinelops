import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type RequestHandler, type Router } from 'express';
import helmet from 'helmet';
import type { AppConfig } from '../config/env.js';
import { jsonReplacer } from '../common/json.js';
import type { Metrics } from '../ops/metrics.js';
import { CORRELATION_HEADER, correlationId } from './correlation.js';
import { errorHandler, notFoundHandler } from './errorHandler.js';

export interface AppParts {
  config: AppConfig;
  metrics: Metrics;
  /** Routers mounted in order (ops endpoints, API modules, docs...). */
  routers: Router[];
  /**
   * Authentication / rate limiting / access rules. They run before the body parser, so an anonymous or rate
   * limited request is rejected without its body ever being read (same order as the former filter chain).
   */
  security?: RequestHandler[];
}

/** Builds the Express application with the platform-wide middleware stack. */
export function createApp({ config, metrics, routers, security = [] }: AppParts): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('json replacer', jsonReplacer);
  app.set('etag', false);

  app.use(correlationId);
  app.use(httpMetrics(metrics));
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { defaultSrc: ["'self'"], frameAncestors: ["'none'"], objectSrc: ["'none'"] },
      },
      referrerPolicy: { policy: 'no-referrer' },
      frameguard: { action: 'deny' },
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );
  app.use(
    cors({
      origin: config.security.corsAllowedOrigins,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'X-Organization-Id', 'X-API-Key', CORRELATION_HEADER],
      exposedHeaders: [CORRELATION_HEADER, 'Content-Disposition'],
      credentials: true,
      maxAge: 3600,
    }),
  );
  app.use((_req, res, next) => {
    // API responses are per-user and must never be cached by shared proxies.
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(cookieParser());
  for (const h of security) app.use(h);
  app.use(express.json({ limit: '1mb', strict: false }));

  for (const r of routers) app.use(r);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

function httpMetrics(metrics: Metrics): RequestHandler {
  return (req, res, next) => {
    const end = metrics.httpRequests.startTimer();
    res.on('finish', () => {
      // Use the matched route template (bounded cardinality), never the raw URL.
      const route = req.route?.path ? `${req.baseUrl}${String(req.route.path)}` : res.statusCode === 404 ? 'NOT_FOUND' : 'UNKNOWN';
      const s = res.statusCode;
      const outcome = s < 200 ? 'INFORMATIONAL' : s < 300 ? 'SUCCESS' : s < 400 ? 'REDIRECTION' : s < 500 ? 'CLIENT_ERROR' : 'SERVER_ERROR';
      end({ method: req.method, uri: route, status: String(s), outcome });
    });
    next();
  };
}
