import type { ApiRouter } from '../http/router.js';
import { parseBody, pathUuid, queryUuid } from '../http/validation.js';
import { MonitorRequestSchema } from '../monitor/routes.js';
import type { TenantResolver } from '../security/tenant.js';
import type { MonitorTester } from './monitorTester.js';

/** The two endpoints that execute real checks on demand (rate limited per user by the "test" bucket). */
export function monitorTestRoutes(r: ApiRouter, tester: MonitorTester, tenants: TenantResolver): void {
  r.post(
    '/api/monitors/test',
    async (req) => {
      const t = await tenants.require(req, 'MEMBER');
      return tester.testDraft(t, parseBody(MonitorRequestSchema, req.body), queryUuid(req, 'existingId'));
    },
    { tenant: true, body: MonitorRequestSchema, query: ['existingId'], summary: 'Test an unsaved monitor configuration' },
  );
  r.post('/api/monitors/:id/test', async (req) => tester.test(await tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), {
    tenant: true,
    summary: 'Run a check now (recorded as a MANUAL check; does not change monitor health)',
  });
}
