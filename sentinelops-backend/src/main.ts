import { loadConfig } from './config/env.js';
import { getLogger, initLogger } from './config/logger.js';
import { createContext } from './bootstrap/context.js';
import { buildApp, startHttpServer } from './bootstrap/server.js';
import { startRealtime } from './realtime/realtimeModule.js';
import { apiRouters, createModules, securityHandlers, startBackground } from './bootstrap/modules.js';

/**
 * Entry point. SENTINELOPS_ROLE selects what this process runs:
 *   api    - REST API, WebSocket, scheduler, notification dispatcher, analytics jobs
 *   worker - monitoring check workers and recovery runner (plus ops endpoints)
 *   all    - everything in one process (local development)
 */
async function main() {
  const config = loadConfig();
  initLogger(config.log.level, config.log.format);
  const log = getLogger('main');
  const ctx = createContext(config);

  const modules = createModules(ctx);
  const app = buildApp(ctx, config.runsApi ? { routers: apiRouters(ctx, modules), security: securityHandlers(ctx, modules) } : undefined);
  const server = await startHttpServer(ctx, app);
  if (config.runsApi) await startRealtime(ctx, modules, server, {}, app.get('trust proxy fn') as (addr: string, hop: number) => boolean);
  await startBackground(ctx, modules);
  log.info({ role: config.role, region: config.region, worker: ctx.identity.id }, 'SentinelOps started');

  let signalled = false;
  const shutdown = async (signal: string) => {
    if (signalled) return;
    signalled = true;
    log.info({ signal }, 'Shutdown signal received');
    const hardStop = setTimeout(() => {
      log.error('Shutdown timed out, exiting');
      process.exit(1);
    }, config.shutdownTimeoutMs + 5000);
    hardStop.unref();
    await ctx.lifecycle.shutdown(config.shutdownTimeoutMs);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    ctx.metrics.errors.inc({ component: 'unhandledRejection' });
    log.error({ err: reason }, 'Unhandled promise rejection');
  });
}

main().catch((err) => {
  getLogger('main').fatal({ err }, 'Startup failed');
  process.exit(1);
});
