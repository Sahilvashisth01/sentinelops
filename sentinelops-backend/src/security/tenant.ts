import type { Request } from 'express';
import type { Redis } from 'ioredis';
import type { Db } from '../config/prisma.js';
import { currentContext } from '../config/context.js';
import { getLogger } from '../config/logger.js';
import { ApiException } from '../common/errors.js';
import { ROLES, type Role } from '../db/enums.js';
import { UUID_RE } from '../http/validation.js';
import { currentUser, humanUser, isApiKey, label, roleAtLeast, type Tenant } from './principal.js';

const log = getLogger('tenant');
export const TENANT_HEADER = 'X-Organization-Id';
const CACHE_TTL_SECONDS = 60;

/**
 * Membership role lookup cached in Redis (60s TTL, evicted on every membership change). Redis is only a cache:
 * any Redis failure falls back to PostgreSQL, the source of truth.
 */
export class MembershipLookup {
  constructor(
    private readonly prisma: Db,
    private readonly redis: Redis,
  ) {}

  private key(orgId: string, userId: string) {
    return `sentinel:cache:membership::${orgId}:${userId}`;
  }

  async roleOf(orgId: string, userId: string): Promise<Role | null> {
    const key = this.key(orgId, userId);
    try {
      const cached = await this.redis.get(key);
      if (cached) {
        const parsed: unknown = JSON.parse(cached);
        // Accept both the plain form and Jackson's default-typing form ["...Role","ADMIN"].
        const value = Array.isArray(parsed) ? parsed[1] : parsed;
        if (typeof value === 'string' && (ROLES as readonly string[]).includes(value)) return value as Role;
      }
    } catch (e) {
      log.debug({ err: (e as Error).message }, 'Membership cache read failed');
    }
    const m = await this.prisma.organizationMember.findFirst({ where: { organizationId: orgId, userId }, select: { role: true } });
    const role = (m?.role as Role | undefined) ?? null;
    if (role) {
      try {
        await this.redis.set(key, JSON.stringify(role), 'EX', CACHE_TTL_SECONDS);
      } catch (e) {
        log.debug({ err: (e as Error).message }, 'Membership cache write failed');
      }
    }
    return role;
  }

  async evict(orgId: string, userId: string): Promise<void> {
    try {
      await this.redis.del(this.key(orgId, userId));
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Membership cache eviction failed');
    }
  }
}

/**
 * Resolves and authorizes the organization a request acts on. Every organization-scoped service call goes
 * through `require`; the returned `orgId` is then a mandatory predicate in every query, so tenant isolation is
 * enforced server side regardless of what the client sends.
 */
export class TenantResolver {
  constructor(private readonly memberships: MembershipLookup) {}

  async require(req: Request, minimum: Role): Promise<Tenant> {
    const user = currentUser(req);
    const orgId = headerOrgId(req);
    let role: Role;
    if (isApiKey(user)) {
      if (orgId !== user.apiKeyOrgId) throw ApiException.forbidden('API key is not valid for this organization');
      role = user.apiKeyRole!;
    } else {
      const r = await this.memberships.roleOf(orgId, user.userId!);
      if (r === null) throw ApiException.forbidden('You are not a member of this organization');
      role = r;
    }
    if (!roleAtLeast(role, minimum)) throw ApiException.forbidden(`Requires ${minimum} role`);
    const ctx = currentContext();
    if (ctx) ctx.orgId = orgId;
    return { orgId, userId: user.userId, role, actorLabel: label(user) };
  }

  /** Membership check for an explicitly given org id (path variable based endpoints). */
  async requireFor(req: Request, orgId: string, minimum: Role): Promise<Tenant> {
    const user = humanUser(req);
    const role = await this.memberships.roleOf(orgId, user.userId);
    if (role === null) throw ApiException.notFound('Organization');
    if (!roleAtLeast(role, minimum)) throw ApiException.forbidden(`Requires ${minimum} role`);
    return { orgId, userId: user.userId, role, actorLabel: label(user) };
  }
}

function headerOrgId(req: Request): string {
  const value = req.get(TENANT_HEADER);
  if (value === undefined || value.trim() === '') throw ApiException.badRequest(`Missing header ${TENANT_HEADER}`);
  if (!UUID_RE.test(value.trim())) throw ApiException.badRequest(`Invalid ${TENANT_HEADER}`);
  return value.trim().toLowerCase();
}
