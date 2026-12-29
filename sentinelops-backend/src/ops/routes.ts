import { Router, type RequestHandler } from 'express';
import type { AppConfig } from '../config/env.js';
import { safeEqual } from '../common/hashing.js';
import type { HealthRegistry } from './health.js';
import type { Metrics } from './metrics.js';

export type OpsEndpoint = () => Promise<unknown> | unknown;

/**
 * Operational endpoints (former Spring Boot Actuator). `/actuator/health` (+ liveness/readiness) is public and
 * returns only the aggregate status; details and every other endpoint require the OPS basic-auth credentials.
 */
export function opsRouter(
  config: AppConfig,
  health: HealthRegistry,
  metrics: Metrics,
  extra: Record<string, OpsEndpoint> = {},
): Router {
  const router = Router();
  const isOps = (header: string | undefined) => {
    if (!header?.startsWith('Basic ')) return false;
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return false;
    const userOk = safeEqual(decoded.slice(0, idx), config.security.opsUsername);
    const passOk = safeEqual(decoded.slice(idx + 1), config.security.opsPassword);
    return userOk && passOk;
  };
  const requireOps: RequestHandler = (req, res, next) => {
    if (isOps(req.get('authorization'))) return next();
    res.setHeader('WWW-Authenticate', 'Basic realm="SentinelOps Ops"');
    res.status(401).json({ status: 401, code: 'UNAUTHORIZED', message: 'Authentication required' });
  };

  router.get('/actuator/health', async (req, res) => {
    const result = await health.check();
    const body = isOps(req.get('authorization'))
      ? { status: result.status, components: result.components, groups: ['liveness', 'readiness'] }
      : { status: result.status, groups: ['liveness', 'readiness'] };
    res.status(result.status === 'UP' ? 200 : 503).json(body);
  });
  // Liveness: the process is running and its event loop responds. Never depends on external systems.
  router.get('/actuator/health/liveness', (_req, res) => {
    res.json({ status: 'UP' });
  });
  // Readiness: able to serve traffic, i.e. the database (source of truth) is reachable.
  router.get('/actuator/health/readiness', async (_req, res) => {
    const result = await health.check(['db']);
    res.status(result.status === 'UP' ? 200 : 503).json({ status: result.status });
  });

  router.get('/actuator/info', requireOps, (_req, res) => {
    res.json({ app: { name: 'sentinelops', role: config.role, region: config.region, runtime: `node ${process.version}` } });
  });

  router.get('/actuator/prometheus', requireOps, async (_req, res) => {
    res.setHeader('Content-Type', metrics.registry.contentType);
    res.send(await metrics.registry.metrics());
  });

  router.get('/actuator/metrics', requireOps, async (_req, res) => {
    const all = await metrics.registry.getMetricsAsJSON();
    res.json({ names: all.map((m) => m.name).sort() });
  });

  router.get('/actuator/metrics/:name', requireOps, async (req, res) => {
    const metric = metrics.registry.getSingleMetric(String(req.params.name));
    if (!metric) {
      res.status(404).json({ status: 404, code: 'NOT_FOUND', message: 'Metric not found' });
      return;
    }
    const data = await metric.get();
    res.json({
      name: data.name,
      description: data.help,
      type: data.type,
      measurements: data.values.map((v) => ({
        statistic: (v as { metricName?: string }).metricName ?? 'VALUE',
        value: v.value,
        tags: v.labels,
      })),
    });
  });

  for (const [name, handler] of Object.entries(extra)) {
    router.get(`/actuator/${name}`, requireOps, async (_req, res) => {
      res.json(await handler());
    });
  }

  return router;
}
