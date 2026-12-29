import { RECOVERY_ACTION_TYPES, RECOVERY_EXECUTION_STATUSES, SEVERITIES } from '../db/enums.js';
import { ApiRouter } from '../http/router.js';
import {
  notBlank,
  object,
  optBool,
  optDecimal,
  optEnum,
  optString,
  parseBody,
  pathUuid,
  primBool,
  primInt,
  queryEnum,
  queryInt,
  queryUuid,
  reqEnum,
  reqList,
  MSG,
} from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';
import type { RecoveryService } from './recoveryService.js';

const DAY_MS = 86_400_000;

export const PolicyRequestSchema = object({
  name: notBlank({ max: 120 }),
  description: optString({ max: 500 }),
  enabled: optBool(),
  minSeverity: optEnum(SEVERITIES as unknown as ['INFO', 'WARNING', 'MAJOR', 'CRITICAL']),
  actions: reqList(reqEnum(RECOVERY_ACTION_TYPES as unknown as ['RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM']), { notEmpty: true, max: 3 }),
  initialDelaySeconds: primInt({ min: 0, max: 3600 }),
  maxAttempts: primInt({ min: 1, max: 10 }),
  backoffBaseSeconds: primInt({ min: 1, max: 3600 }),
  backoffMultiplier: optDecimal({ min: '1.0', max: '10.0' }),
  maxBackoffSeconds: primInt({ min: 1, max: 86400 }),
  cooldownSeconds: primInt({ min: 0, max: 86400 }),
  actionTimeoutSeconds: primInt({ min: 1, max: 60 }),
  verificationChecks: primInt({ min: 1, max: 10 }),
  verificationDelaySeconds: primInt({ min: 0, max: 600 }),
  requiresApproval: primBool(),
  webhookUrl: optString({ max: 2048 }),
  webhookSecret: optString({ max: 256 }),
  webhookIdempotent: primBool(),
  escalateOnFailure: optBool(),
}).superRefine((v, ctx) => {
  // @NotNull BigDecimal backoffMultiplier
  if (v.backoffMultiplier == null) ctx.addIssue({ code: 'custom', path: ['backoffMultiplier'], message: MSG.notNull });
});

export function recoveryRoutes(service: RecoveryService, tenants: TenantResolver) {
  const r = new ApiRouter('Recovery');
  const body = (req: { body: unknown }) => {
    const b = parseBody(PolicyRequestSchema, req.body);
    return { ...b, backoffMultiplier: b.backoffMultiplier! };
  };
  r.get('/api/recovery/policies', async (req) => service.listPolicies(await tenants.require(req, 'VIEWER')), { tenant: true });
  r.get('/api/recovery/policies/:id', async (req) => service.getPolicy(await tenants.require(req, 'VIEWER'), pathUuid(req, 'id')), { tenant: true });
  r.post('/api/recovery/policies', async (req) => service.createPolicy(await tenants.require(req, 'ADMIN'), body(req)), {
    status: 201,
    tenant: true,
    body: PolicyRequestSchema,
  });
  r.put('/api/recovery/policies/:id', async (req) => {
    const t = await tenants.require(req, 'ADMIN');
    return service.updatePolicy(t, pathUuid(req, 'id'), body(req));
  }, { tenant: true, body: PolicyRequestSchema });
  r.delete('/api/recovery/policies/:id', async (req) => service.deletePolicy(await tenants.require(req, 'ADMIN'), pathUuid(req, 'id')), {
    status: 204,
    tenant: true,
  });
  r.get(
    '/api/recovery/executions',
    async (req) => {
      const t = await tenants.require(req, 'VIEWER');
      return service.listExecutions(
        t,
        { status: queryEnum(req, 'status', RECOVERY_EXECUTION_STATUSES), policyId: queryUuid(req, 'policyId'), monitorId: queryUuid(req, 'monitorId') },
        queryInt(req, 'page', 0),
        queryInt(req, 'size', 25),
      );
    },
    { tenant: true, query: ['status', 'policyId', 'monitorId', 'page', 'size'] },
  );
  r.get('/api/recovery/executions/by-incident/:incidentId', async (req) =>
    service.forIncident(await tenants.require(req, 'VIEWER'), pathUuid(req, 'incidentId')), { tenant: true });
  r.post('/api/recovery/executions/:id/approve', async (req) => service.approve(await tenants.require(req, 'ADMIN'), pathUuid(req, 'id')), {
    tenant: true,
    summary: 'Approve a recovery execution that is waiting for manual approval',
  });
  r.post('/api/recovery/executions/:id/reject', async (req) => service.reject(await tenants.require(req, 'ADMIN'), pathUuid(req, 'id')), { tenant: true });
  r.get('/api/recovery/stats', async (req) => {
    const t = await tenants.require(req, 'VIEWER');
    const days = Math.min(Math.max(queryInt(req, 'days', 30), 1), 365);
    return service.stats(t, new Date(Date.now() - days * DAY_MS));
  }, { tenant: true, query: ['days'] });
  return r.build();
}
