import { OpenAPIRegistry, OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import express, { type Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { getLogger } from '../config/logger.js';
import { ROUTE_DOCS, type RouteDoc } from '../http/router.js';

const log = getLogger('openapi');

const ERROR_SCHEMA = {
  type: 'object',
  properties: {
    timestamp: { type: 'string', format: 'date-time' },
    status: { type: 'integer' },
    code: { type: 'string' },
    message: { type: 'string' },
    path: { type: 'string' },
    correlationId: { type: 'string' },
    errors: { type: 'array', items: { type: 'object', properties: { field: { type: 'string' }, message: { type: 'string' } } } },
  },
} as const;

function registerRoute(registry: OpenAPIRegistry, d: RouteDoc, withBody: boolean) {
  const params = [...d.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
  registry.registerPath({
    method: d.method,
    path: d.path,
    tags: [d.tag],
    summary: d.summary,
    security: d.public ? [] : [{ bearerAuth: [] }, { apiKey: [] }],
    request: {
      ...(withBody && d.body ? { body: { content: { 'application/json': { schema: d.body } }, required: true } } : {}),
    },
    parameters: [
      ...params.map((name) => ({ name, in: 'path' as const, required: true, schema: { type: 'string' as const } })),
      ...(d.query ?? []).map((name) => ({ name, in: 'query' as const, required: false, schema: { type: 'string' as const } })),
      ...(d.tenant ? [{ name: 'X-Organization-Id', in: 'header' as const, required: true, schema: { type: 'string' as const, format: 'uuid' } }] : []),
    ],
    responses: {
      [String(d.status)]: {
        description: d.status === 204 ? 'No content' : 'Success',
        ...(d.status === 204 ? {} : { content: { [d.produces ?? 'application/json']: { schema: { type: 'object' } } } }),
      },
      400: { description: 'Validation failed / malformed request', content: { 'application/json': { schema: ERROR_SCHEMA } } },
      ...(d.public ? {} : { 401: { description: 'Authentication required' }, 403: { description: 'Insufficient role or wrong organization' } }),
      429: { description: 'Rate limited' },
    },
  });
}

/** Builds the OpenAPI 3 document from the registered routes and their Zod request schemas. */
export function buildOpenApiDocument(): Record<string, unknown> {
  const registry = new OpenAPIRegistry();
  registry.registerComponent('securitySchemes', 'bearerAuth', { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });
  registry.registerComponent('securitySchemes', 'apiKey', { type: 'apiKey', in: 'header', name: 'X-API-Key' });
  for (const d of ROUTE_DOCS) {
    try {
      // Validate that the body schema renders before committing the route.
      const probe = new OpenAPIRegistry();
      registerRoute(probe, d, true);
      new OpenApiGeneratorV3(probe.definitions).generateDocument({ openapi: '3.0.3', info: { title: 'probe', version: '0' } });
      registerRoute(registry, d, true);
    } catch (e) {
      log.debug({ path: d.path, err: (e as Error).message }, 'Request schema not renderable, documenting without body');
      registerRoute(registry, d, false);
    }
  }
  const doc = new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'SentinelOps API',
      version: '1.0.0',
      description:
        'API reliability & recovery platform. Authenticate with `Authorization: Bearer <access token>` (POST /api/auth/login) or ' +
        '`X-API-Key: so_...`; organization-scoped endpoints require the `X-Organization-Id` header.',
    },
  });
  return doc as unknown as Record<string, unknown>;
}

/** Serves `/v3/api-docs` (JSON) and Swagger UI at `/swagger-ui.html`. */
export function docsRouter(): Router {
  const router = express.Router();
  let cached: Record<string, unknown> | undefined;
  const doc = () => (cached ??= buildOpenApiDocument());
  router.get('/v3/api-docs', (_req, res) => {
    res.json(doc());
  });
  // Swagger UI ships inline bootstrap code; relax CSP for the documentation pages only.
  router.use(['/swagger-ui', '/swagger-ui.html'], (_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    next();
  });
  router.get('/swagger-ui.html', (_req, res) => res.redirect(302, '/swagger-ui/'));
  router.use('/swagger-ui', swaggerUi.serveFiles(undefined, { swaggerUrl: '/v3/api-docs' }), swaggerUi.setup(undefined, { swaggerUrl: '/v3/api-docs' }));
  return router;
}
