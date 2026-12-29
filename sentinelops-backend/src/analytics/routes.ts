import type { Request } from 'express';
import { ApiRouter } from '../http/router.js';
import { queryInstant, queryString, queryUuid } from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';
import type { AnalyticsService } from './analyticsService.js';

const range = (req: Request) => ({ range: queryString(req, 'range'), from: queryInstant(req, 'from'), to: queryInstant(req, 'to') });
const RANGE = ['range', 'from', 'to'];

export function analyticsRoutes(service: AnalyticsService, tenants: TenantResolver) {
  const r = new ApiRouter('Analytics');
  r.get('/api/analytics/overview', async (req) => service.overview(await tenants.require(req, 'VIEWER')), { tenant: true });
  r.get('/api/analytics/uptime', async (req) => {
    const t = await tenants.require(req, 'VIEWER');
    return service.uptime(t, range(req), queryUuid(req, 'monitorId'));
  }, { tenant: true, query: [...RANGE, 'monitorId'], summary: 'Uptime = (successful + degraded) / total scheduled checks. range = 1h | 24h | 7d | 30d | custom' });
  r.get('/api/analytics/latency', async (req) => {
    const t = await tenants.require(req, 'VIEWER');
    return service.latency(t, range(req), queryUuid(req, 'monitorId'));
  }, { tenant: true, query: [...RANGE, 'monitorId'] });
  r.get('/api/analytics/incidents', async (req) => {
    const t = await tenants.require(req, 'VIEWER');
    return service.incidentStats(t, range(req), queryUuid(req, 'monitorId'));
  }, { tenant: true, query: [...RANGE, 'monitorId'], summary: 'Incident frequency, MTTD (first failure -> detection) and MTTR (first failure -> resolution)' });
  r.get('/api/analytics/recovery', async (req) => service.recoveryStats(await tenants.require(req, 'VIEWER'), range(req)), { tenant: true, query: RANGE });
  r.get('/api/analytics/monitors', async (req) => service.monitors(await tenants.require(req, 'VIEWER'), range(req)), { tenant: true, query: RANGE });
  return r.build();
}
