import { ApiRouter } from '../http/router.js';
import { notBlank, object, optUuid, parseBody, pathUuid, reqInstant } from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';
import type { MaintenanceService } from './maintenance.js';

export const WindowRequest = object({ title: notBlank({ max: 160 }), monitorId: optUuid(), startsAt: reqInstant(), endsAt: reqInstant() });

export function maintenanceRoutes(service: MaintenanceService, tenants: TenantResolver) {
  const r = new ApiRouter('Maintenance windows');
  r.get('/api/maintenance-windows', async (req) => service.list(await tenants.require(req, 'VIEWER')), { tenant: true });
  r.post('/api/maintenance-windows', async (req) => service.create(await tenants.require(req, 'MEMBER'), parseBody(WindowRequest, req.body)), {
    status: 201,
    tenant: true,
    body: WindowRequest,
  });
  r.delete('/api/maintenance-windows/:id', async (req) => service.delete(await tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), {
    status: 204,
    tenant: true,
  });
  return r.build();
}
