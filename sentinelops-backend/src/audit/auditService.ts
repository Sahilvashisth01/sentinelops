import type { Db, Tx } from '../config/prisma.js';
import { currentContext } from '../config/context.js';
import type { Tenant } from '../security/principal.js';

export const SYSTEM_ACTOR = 'system';

/**
 * Append-only audit trail of user and system actions. Writes go through the caller's transaction client when
 * one is given, so an audit record commits (or rolls back) together with the change it describes.
 */
export class AuditService {
  constructor(private readonly prisma: Db) {}

  record(tenant: Tenant, action: string, resourceType: string, resourceId: unknown, details: string | null, tx?: Tx) {
    return this.write(tenant.orgId, tenant.userId, tenant.actorLabel, action, resourceType, resourceId, details, tx);
  }

  system(orgId: string | null, action: string, resourceType: string, resourceId: unknown, details: string | null, tx?: Tx) {
    return this.write(orgId, null, SYSTEM_ACTOR, action, resourceType, resourceId, details, tx);
  }

  async write(
    orgId: string | null,
    actorId: string | null,
    actorLabel: string | null,
    action: string,
    resourceType: string,
    resourceId: unknown,
    details: string | null | undefined,
    tx?: Tx,
  ): Promise<void> {
    const ctx = currentContext();
    await (tx ?? this.prisma).auditLog.create({
      data: {
        organizationId: orgId,
        actorId,
        actorLabel,
        action,
        resourceType,
        resourceId: resourceId === null || resourceId === undefined ? null : String(resourceId),
        details: details == null ? null : details.length > 2000 ? details.substring(0, 2000) : details,
        ipAddress: ctx?.ip ?? null,
        correlationId: ctx?.correlationId ?? null,
        createdAt: new Date(),
      },
    });
  }
}
