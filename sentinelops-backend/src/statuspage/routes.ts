import { ANNOUNCEMENT_KINDS } from '../db/enums.js';
import { ApiRouter } from '../http/router.js';
import { list, notBlank, object, optBool, optInstant, optString, parseBody, pathUuid, reqUuid } from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';
import type { StatusPageService } from './statusPageService.js';

export const ComponentInput = object({ monitorId: reqUuid(), displayName: notBlank({ max: 120 }) });
export const PageRequestSchema = object({
  title: notBlank({ max: 120 }),
  slug: notBlank({ min: 3, max: 60, pattern: /^[a-z0-9]+(-[a-z0-9]+)*$/, patternMessage: 'lowercase letters, digits and dashes only' }),
  description: optString({ max: 1000 }),
  published: optBool(),
  components: list(ComponentInput, { max: 50 }),
});
export const AnnouncementRequestSchema = object({
  kind: notBlank({ pattern: new RegExp(`^(${ANNOUNCEMENT_KINDS.join('|')})$`) }),
  title: notBlank({ max: 160 }),
  body: notBlank({ max: 2000 }),
  startsAt: optInstant(),
  endsAt: optInstant(),
});

export function statusPageRoutes(service: StatusPageService, tenants: TenantResolver) {
  const r = new ApiRouter('Status pages');
  r.get('/api/status-pages', async (req) => service.list(await tenants.require(req, 'VIEWER')), { tenant: true });
  r.get('/api/status-pages/:id', async (req) => service.get(await tenants.require(req, 'VIEWER'), pathUuid(req, 'id')), { tenant: true });
  r.post('/api/status-pages', async (req) => service.create(await tenants.require(req, 'ADMIN'), parseBody(PageRequestSchema, req.body)), {
    status: 201,
    tenant: true,
    body: PageRequestSchema,
  });
  r.put('/api/status-pages/:id', async (req) => {
    const t = await tenants.require(req, 'ADMIN');
    return service.update(t, pathUuid(req, 'id'), parseBody(PageRequestSchema, req.body));
  }, { tenant: true, body: PageRequestSchema });
  r.delete('/api/status-pages/:id', async (req) => service.delete(await tenants.require(req, 'ADMIN'), pathUuid(req, 'id')), { status: 204, tenant: true });
  r.post('/api/status-pages/:id/announcements', async (req) => {
    const t = await tenants.require(req, 'MEMBER');
    const id = pathUuid(req, 'id');
    const b = parseBody(AnnouncementRequestSchema, req.body);
    return service.announce(t, id, { ...b, kind: b.kind });
  }, { status: 201, tenant: true, body: AnnouncementRequestSchema });
  r.delete('/api/status-pages/:id/announcements/:announcementId', async (req) => {
    const t = await tenants.require(req, 'MEMBER');
    await service.deleteAnnouncement(t, pathUuid(req, 'id'), pathUuid(req, 'announcementId'));
  }, { status: 204, tenant: true });
  return r.build();
}

/** Public, unauthenticated status endpoint (never exposes URLs, configuration or credentials). */
export function publicStatusRoutes(service: StatusPageService) {
  const r = new ApiRouter('Public status');
  r.get(
    '/api/public/status/:slug',
    async (req, res) => {
      const slug = String(req.params.slug ?? '');
      if (!/^[a-z0-9-]{3,60}$/.test(slug)) {
        res.status(404).end();
        return;
      }
      const body = await service.publicStatus(slug);
      res.status(200).set('Cache-Control', 'max-age=15, public').json(body);
    },
    { public: true },
  );
  return r.build();
}
