import { CHANNEL_TYPES, NOTIFICATION_STATUSES, SEVERITIES } from '../db/enums.js';
import { ApiRouter } from '../http/router.js';
import {
  list,
  notBlank,
  notNullString,
  object,
  optBool,
  optEnum,
  optInt,
  optString,
  parseBody,
  pathUuid,
  queryEnum,
  queryInt,
  queryUuid,
  reqEnum,
  reqUuid,
} from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';
import type { NotificationService } from './notificationService.js';

export const ChannelConfigInput = object({
  recipients: list(notNullString({ email: true, max: 320 }), { max: 20 }),
  webhookUrl: optString({ max: 2048 }),
  secret: optString({ max: 256 }),
});
export const ChannelRequestSchema = object({
  name: notBlank({ max: 120 }),
  type: reqEnum(CHANNEL_TYPES as unknown as ['EMAIL', 'SLACK', 'WEBHOOK']),
  config: ChannelConfigInput.nullish(),
  minSeverity: optEnum(SEVERITIES as unknown as ['INFO', 'WARNING', 'MAJOR', 'CRITICAL']),
  monitorIds: list(reqUuid(), { max: 200 }),
  notifyOnOpen: optBool(),
  notifyOnResolve: optBool(),
  notifyOnEscalation: optBool(),
  cooldownSeconds: optInt({ min: 0, max: 86400 }),
  enabled: optBool(),
});

/** Channel management, history and inbox. `POST /channels/{id}/test` is added by the delivery engine (NotificationEngine). */
export function notificationRoutes(service: NotificationService, tenants: TenantResolver, extend?: (r: ApiRouter) => void) {
  const r = new ApiRouter('Notifications');
  r.get('/api/notifications/channels', async (req) => service.list(await tenants.require(req, 'VIEWER')), { tenant: true });
  r.post('/api/notifications/channels', async (req) => service.create(await tenants.require(req, 'ADMIN'), parseBody(ChannelRequestSchema, req.body)), {
    status: 201,
    tenant: true,
    body: ChannelRequestSchema,
  });
  r.put('/api/notifications/channels/:id', async (req) => {
    const t = await tenants.require(req, 'ADMIN');
    return service.update(t, pathUuid(req, 'id'), parseBody(ChannelRequestSchema, req.body));
  }, { tenant: true, body: ChannelRequestSchema });
  r.delete('/api/notifications/channels/:id', async (req) => service.delete(await tenants.require(req, 'ADMIN'), pathUuid(req, 'id')), {
    status: 204,
    tenant: true,
  });
  extend?.(r);
  r.get(
    '/api/notifications/deliveries',
    async (req) => {
      const t = await tenants.require(req, 'VIEWER');
      return service.history(t, queryUuid(req, 'channelId'), queryEnum(req, 'status', NOTIFICATION_STATUSES), queryInt(req, 'page', 0), queryInt(req, 'size', 25));
    },
    { tenant: true, query: ['channelId', 'status', 'page', 'size'] },
  );
  r.post('/api/notifications/deliveries/:id/retry', async (req) => service.retry(await tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), {
    status: 202,
    tenant: true,
  });
  r.get('/api/notifications/inbox', async (req) => service.inbox(await tenants.require(req, 'VIEWER'), queryInt(req, 'size', 20)), {
    tenant: true,
    query: ['size'],
  });
  r.post('/api/notifications/inbox/read-all', async (req) => service.markAllRead(await tenants.require(req, 'VIEWER')), { status: 204, tenant: true });
  r.post('/api/notifications/inbox/:id/read', async (req) => service.markRead(await tenants.require(req, 'VIEWER'), pathUuid(req, 'id')), {
    status: 204,
    tenant: true,
  });
  return r;
}
