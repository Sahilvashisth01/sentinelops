import { pageOf, pageRequest } from '../common/pagination.js';
import type { Db } from '../config/prisma.js';
import { ApiRouter } from '../http/router.js';
import { queryInstant, queryInt, queryString } from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';

const SORTS = new Set(['createdAt']);

export function auditRoutes(prisma: Db, tenants: TenantResolver) {
  const r = new ApiRouter('Audit');
  r.get(
    '/api/audit-logs',
    async (req) => {
      const t = await tenants.require(req, 'VIEWER');
      const page = pageRequest(queryInt(req, 'page', 0), queryInt(req, 'size', 50), 'createdAt,desc', SORTS, 'createdAt,desc');
      const action = queryString(req, 'action')?.trim() || undefined;
      const resourceType = queryString(req, 'resourceType')?.trim() || undefined;
      const from = queryInstant(req, 'from');
      const to = queryInstant(req, 'to');
      const q = queryString(req, 'q')?.trim().toLowerCase();
      const where = {
        organizationId: t.orgId,
        ...(action ? { action } : {}),
        ...(resourceType ? { resourceType } : {}),
        ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
        ...(q
          ? {
              OR: [
                { details: { contains: q, mode: 'insensitive' as const } },
                { actorLabel: { contains: q, mode: 'insensitive' as const } },
                { action: { contains: q, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      };
      const [rows, total] = await Promise.all([
        prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.offset, take: page.size }),
        prisma.auditLog.count({ where }),
      ]);
      return pageOf(rows, total, page, (a) => ({
        id: Number(a.id),
        actorLabel: a.actorLabel,
        action: a.action,
        resourceType: a.resourceType,
        resourceId: a.resourceId,
        details: a.details,
        ipAddress: a.ipAddress,
        correlationId: a.correlationId,
        createdAt: a.createdAt,
      }));
    },
    { tenant: true, query: ['action', 'resourceType', 'from', 'to', 'q', 'page', 'size'], summary: 'Search the audit trail' },
  );
  return r.build();
}
