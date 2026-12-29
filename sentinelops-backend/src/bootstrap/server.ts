import { createServer, type Server } from 'node:http';
import type { RequestHandler, Router } from 'express';
import { getLogger } from '../config/logger.js';
import { createApp } from '../http/app.js';
import { opsRouter } from '../ops/routes.js';
import type { AppContext } from './context.js';

const log = getLogger('server');

export interface ApiParts {
  routers: Router[];
  security: RequestHandler[];
}

/**
 * Builds the HTTP application for the process role. API processes mount every module router behind the security
 * handlers; worker-only processes expose just the operational endpoints (health, metrics) so they can be probed.
 */
export function buildApp(ctx: AppContext, api?: ApiParts) {
  const routers: Router[] = [opsRouter(ctx.config, ctx.health, ctx.metrics, { circuitbreakers: () => ctx.breakers.snapshot() })];
  const runApi = ctx.config.runsApi && api !== undefined;
  if (runApi) routers.push(...api.routers);
  return createApp({ config: ctx.config, metrics: ctx.metrics, routers, security: runApi ? api.security : [] });
}

export async function startHttpServer(ctx: AppContext, app: ReturnType<typeof buildApp>): Promise<Server> {
  const server = createServer(app);
  server.keepAliveTimeout = 65_000; // longer than typical proxy idle timeouts (Nginx: 60s)
  server.headersTimeout = 66_000;
  server.requestTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(ctx.config.port, () => resolve());
  });
  log.info({ port: ctx.config.port, role: ctx.config.role }, 'HTTP server listening');
  ctx.lifecycle.onStop('http', () => closeServer(server));
  return server;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    // Stop accepting new connections, let in-flight requests finish, drop idle keep-alive sockets.
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}
