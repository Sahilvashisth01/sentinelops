import { AUTH_TYPES, MONITOR_STATUSES } from '../db/enums.js';
import { ApiRouter } from '../http/router.js';
import {
  list,
  reqList,
  notBlank,
  object,
  optBool,
  optEnum,
  optString,
  optUuid,
  parseBody,
  pathUuid,
  primBool,
  primInt,
  queryEnum,
  queryInt,
  queryString,
  reqUuid,
} from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';
import type { MonitorService } from './monitorService.js';

export const HeaderInputSchema = object({ name: notBlank({ max: 100 }), value: optString({ max: 4096 }) });
export const AuthInputSchema = object({
  token: optString({ max: 4096 }),
  username: optString({ max: 200 }),
  password: optString({ max: 500 }),
  headerName: optString({ max: 100 }),
  apiKey: optString({ max: 4096 }),
});

export const MonitorRequestSchema = object({
  name: notBlank({ max: 120 }),
  description: optString({ max: 1000 }),
  url: notBlank({ max: 2048 }),
  httpMethod: notBlank({ pattern: /^(GET|HEAD|POST)$/, patternMessage: 'must be GET, HEAD or POST' }),
  postIsSafe: primBool(),
  expectedStatusCodes: optString({ max: 255 }),
  headers: list(HeaderInputSchema, { max: 30 }),
  requestBody: optString({ max: 10000 }),
  authType: optEnum(AUTH_TYPES as unknown as ['NONE', 'BEARER', 'BASIC', 'API_KEY', 'CUSTOM_HEADERS']),
  auth: AuthInputSchema.nullish(),
  checkIntervalSeconds: primInt({ min: 10, max: 86400 }),
  timeoutMs: primInt({ min: 500, max: 30000 }),
  expectedBodyContains: optString({ max: 500 }),
  expectedJsonPath: optString({ max: 255 }),
  expectedJsonValue: optString({ max: 255 }),
  maxResponseTimeMs: primInt({ min: 50, max: 60000 }),
  retryCount: primInt({ min: 0, max: 3 }),
  retryDelayMs: primInt({ min: 0, max: 10000 }),
  followRedirects: primBool(),
  region: optString({ max: 32, pattern: /^[a-z0-9-]*$/ }),
  failureThreshold: primInt({ min: 1, max: 20 }),
  recoveryThreshold: primInt({ min: 1, max: 20 }),
  degradedThreshold: primInt({ min: 1, max: 20 }),
  recoveryPolicyId: optUuid(),
  active: optBool(),
});

export const BulkRequestSchema = object({ ids: reqList(reqUuid(), { notEmpty: true, max: 200 }) });

/** Monitor CRUD. The two "test" endpoints are added by the monitoring engine (they execute real checks). */
export function monitorRoutes(service: MonitorService, tenants: TenantResolver, extend?: (r: ApiRouter) => void) {
  const r = new ApiRouter('Monitors');
  r.get(
    '/api/monitors',
    async (req) =>
      service.list(
        await tenants.require(req, 'VIEWER'),
        queryString(req, 'q'),
        queryEnum(req, 'status', MONITOR_STATUSES),
        queryInt(req, 'page', 0),
        queryInt(req, 'size', 25),
        queryString(req, 'sort'),
      ),
    { tenant: true, query: ['q', 'status', 'page', 'size', 'sort'] },
  );
  r.post('/api/monitors', async (req) => service.create(await tenants.require(req, 'MEMBER'), parseBody(MonitorRequestSchema, req.body)), {
    status: 201,
    tenant: true,
    body: MonitorRequestSchema,
  });
  extend?.(r);
  r.post('/api/monitors/bulk/pause', async (req) => service.bulk(await tenants.require(req, 'MEMBER'), parseBody(BulkRequestSchema, req.body).ids, true), {
    tenant: true,
    body: BulkRequestSchema,
  });
  r.post('/api/monitors/bulk/resume', async (req) => service.bulk(await tenants.require(req, 'MEMBER'), parseBody(BulkRequestSchema, req.body).ids, false), {
    tenant: true,
    body: BulkRequestSchema,
  });
  r.get('/api/monitors/:id', async (req) => service.get(await tenants.require(req, 'VIEWER'), pathUuid(req, 'id')), { tenant: true });
  r.put('/api/monitors/:id', async (req) => {
    const t = await tenants.require(req, 'MEMBER');
    return service.update(t, pathUuid(req, 'id'), parseBody(MonitorRequestSchema, req.body));
  }, { tenant: true, body: MonitorRequestSchema });
  r.delete('/api/monitors/:id', async (req) => service.delete(await tenants.require(req, 'ADMIN'), pathUuid(req, 'id')), { status: 204, tenant: true });
  r.post('/api/monitors/:id/pause', async (req) => service.pause(await tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), { tenant: true });
  r.post('/api/monitors/:id/resume', async (req) => service.resume(await tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), { tenant: true });
  r.post('/api/monitors/:id/duplicate', async (req) => service.duplicate(await tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), {
    status: 201,
    tenant: true,
  });
  r.get(
    '/api/monitors/:id/checks',
    async (req) => {
      const t = await tenants.require(req, 'VIEWER');
      return service.checks(t, pathUuid(req, 'id'), queryInt(req, 'page', 0), queryInt(req, 'size', 50));
    },
    { tenant: true, query: ['page', 'size'] },
  );
  return r;
}
