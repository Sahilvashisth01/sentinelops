import type { Db, Tx } from '../config/prisma.js';
import { ApiException } from '../common/errors.js';
import { randomToken, sha256Hex } from '../common/hashing.js';
import type { Role } from '../db/enums.js';
import type { AuditService } from '../audit/auditService.js';
import type { AccountMailer } from '../auth/accountMailer.js';
import type { Tenant } from '../security/principal.js';
import type { MembershipLookup } from '../security/tenant.js';

const DAY_MS = 86_400_000;

export interface OrganizationDto {
  id: string;
  name: string;
  slug: string;
  checkRetentionDays: number;
  role: Role | null;
  createdAt: Date;
}
export interface MemberDto {
  id: string;
  userId: string;
  email: string | null;
  fullName: string | null;
  role: Role;
  joinedAt: Date;
}
export interface InvitationDto {
  id: string;
  email: string;
  role: Role;
  status: string;
  expiresAt: Date;
  createdAt: Date;
}
export interface ApiKeyDto {
  id: string;
  name: string;
  prefix: string;
  role: Role;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

interface UserLike {
  id: string;
  email: string;
}

/** Case-insensitive e-mail lookup that uses the `lower(email)` unique index. */
export async function findUserByEmail(db: Db | Tx, email: string) {
  const rows = await db.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM users WHERE lower(email) = lower(${email.trim()})`;
  const id = rows[0]?.id;
  return id ? db.user.findUnique({ where: { id } }) : null;
}

/** Normalized, unique URL slug (same algorithm as before: NFD -> ASCII -> dashes, random suffix on collision). */
export async function uniqueSlug(db: Db | Tx, name: string): Promise<string> {
  let base = name
    .normalize('NFD')
    .replace(/[^\x00-\x7F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (base.trim() === '') base = 'org';
  if (base.length > 60) base = base.substring(0, 60);
  let slug = base;
  while ((await db.organization.count({ where: { slug } })) > 0) {
    slug = `${base}-${randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
  }
  return slug;
}

export class OrganizationService {
  constructor(
    private readonly prisma: Db,
    private readonly memberships: MembershipLookup,
    private readonly audit: AuditService,
    private readonly mailer: AccountMailer,
    private readonly exposeDevTokens: boolean,
  ) {}

  /** Creates an organization with `owner` as its first ADMIN (runs inside the caller's transaction). */
  async createForUser(tx: Tx, name: string, owner: UserLike) {
    const org = await tx.organization.create({
      data: { name: name.trim(), slug: await uniqueSlug(tx, name), createdBy: owner.id },
    });
    await tx.organizationMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
    await this.audit.write(org.id, owner.id, owner.email, 'ORGANIZATION_CREATED', 'ORGANIZATION', org.id, org.name, tx);
    return org;
  }

  async create(userId: string, name: string): Promise<OrganizationDto> {
    const org = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user) throw ApiException.notFound('User');
      return this.createForUser(tx, name, user);
    });
    await this.memberships.evict(org.id, userId);
    return toOrgDto(org, 'ADMIN');
  }

  /** The user's oldest membership. */
  async defaultOrganizationFor(db: Db | Tx, userId: string): Promise<string | null> {
    const m = await db.organizationMember.findFirst({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { organizationId: true } });
    return m?.organizationId ?? null;
  }

  async listForUser(userId: string): Promise<OrganizationDto[]> {
    const orgs = await this.prisma.organization.findMany({
      where: { organizationMembers: { some: { userId } } },
      include: { organizationMembers: { where: { userId }, select: { role: true } } },
      orderBy: { name: 'asc' },
    });
    return orgs.map((o) => toOrgDto(o, (o.organizationMembers[0]?.role as Role | undefined) ?? null));
  }

  async get(t: Tenant): Promise<OrganizationDto> {
    return toOrgDto(await this.load(this.prisma, t.orgId), t.role);
  }

  async update(t: Tenant, req: { name: string; checkRetentionDays?: number | null }): Promise<OrganizationDto> {
    const org = await this.prisma.$transaction(async (tx) => {
      await this.load(tx, t.orgId);
      const o = await tx.organization.update({
        where: { id: t.orgId },
        data: { name: req.name.trim(), ...(req.checkRetentionDays != null ? { checkRetentionDays: req.checkRetentionDays } : {}) },
      });
      await this.audit.record(t, 'ORGANIZATION_UPDATED', 'ORGANIZATION', o.id, `name=${o.name}, retentionDays=${o.checkRetentionDays}`, tx);
      return o;
    });
    return toOrgDto(org, t.role);
  }

  async listMembers(t: Tenant): Promise<MemberDto[]> {
    const list = await this.prisma.organizationMember.findMany({
      where: { organizationId: t.orgId },
      include: { user: { select: { email: true, fullName: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return list.map((m) => toMemberDto(m, m.user));
  }

  /** Adds an existing user directly; otherwise creates an e-mail invitation. */
  async addMember(t: Tenant, req: { email: string; role: Role }) {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const org = await this.load(tx, t.orgId);
      const user = await findUserByEmail(tx, req.email);
      if (user) {
        const existing = await tx.organizationMember.findFirst({ where: { organizationId: org.id, userId: user.id } });
        if (existing) throw ApiException.conflict('User is already a member');
        const m = await tx.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: req.role } });
        await this.audit.record(t, 'MEMBER_ADDED', 'MEMBER', m.id, `${user.email} as ${req.role}`, tx);
        return { kind: 'member' as const, member: toMemberDto(m, user), userId: user.id };
      }
      const token = randomToken(32);
      const now = new Date();
      const inv = await tx.organizationInvitation.create({
        data: {
          organizationId: org.id,
          email: req.email.toLowerCase().trim(),
          role: req.role,
          tokenHash: sha256Hex(token),
          invitedBy: t.userId,
          createdAt: now,
          expiresAt: new Date(now.getTime() + 7 * DAY_MS),
        },
      });
      await this.audit.record(t, 'MEMBER_INVITED', 'INVITATION', inv.id, `${inv.email} as ${req.role}`, tx);
      return { kind: 'invitation' as const, inv, token, orgName: org.name };
    });
    if (outcome.kind === 'member') {
      await this.memberships.evict(t.orgId, outcome.userId);
      return { member: outcome.member };
    }
    await this.mailer.sendInvitation(outcome.inv.email, outcome.orgName, outcome.token);
    return { invitation: toInvitationDto(outcome.inv), devInviteToken: this.exposeDevTokens ? outcome.token : undefined };
  }

  /** Accepts an invitation for `user` inside the caller's transaction; returns the organization id. */
  async acceptInvitation(tx: Tx, rawToken: string, user: UserLike): Promise<string> {
    const inv = await tx.organizationInvitation.findUnique({ where: { tokenHash: sha256Hex(rawToken) } });
    if (!inv) throw ApiException.badRequest('Invalid invitation');
    if (inv.status !== 'PENDING' || inv.expiresAt.getTime() < Date.now()) throw ApiException.badRequest('Invitation is no longer valid');
    if (inv.email.toLowerCase() !== user.email.toLowerCase()) {
      throw ApiException.badRequest('Invitation was issued for a different e-mail address');
    }
    const existing = await tx.organizationMember.findFirst({ where: { organizationId: inv.organizationId, userId: user.id } });
    if (!existing) await tx.organizationMember.create({ data: { organizationId: inv.organizationId, userId: user.id, role: inv.role } });
    await tx.organizationInvitation.update({ where: { id: inv.id }, data: { status: 'ACCEPTED' } });
    await this.audit.write(inv.organizationId, user.id, user.email, 'INVITATION_ACCEPTED', 'INVITATION', inv.id, null, tx);
    return inv.organizationId;
  }

  async acceptInvitationForUser(rawToken: string, userId: string): Promise<string> {
    const orgId = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user) throw ApiException.notFound('User');
      return this.acceptInvitation(tx, rawToken, user);
    });
    await this.memberships.evict(orgId, userId);
    return orgId;
  }

  async listInvitations(t: Tenant): Promise<InvitationDto[]> {
    const rows = await this.prisma.organizationInvitation.findMany({
      where: { organizationId: t.orgId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toInvitationDto);
  }

  async revokeInvitation(t: Tenant, invitationId: string) {
    await this.prisma.$transaction(async (tx) => {
      const inv = await tx.organizationInvitation.findFirst({ where: { id: invitationId, organizationId: t.orgId } });
      if (!inv) throw ApiException.notFound('Invitation');
      await tx.organizationInvitation.update({ where: { id: inv.id }, data: { status: 'REVOKED' } });
      await this.audit.record(t, 'INVITATION_REVOKED', 'INVITATION', inv.id, inv.email, tx);
    });
  }

  async updateMemberRole(t: Tenant, memberId: string, role: Role): Promise<MemberDto> {
    const result = await this.prisma.$transaction(async (tx) => {
      const m = await tx.organizationMember.findFirst({ where: { id: memberId, organizationId: t.orgId } });
      if (!m) throw ApiException.notFound('Member');
      // Lock the org's admin rows so two concurrent demotions cannot both pass the "last admin" check.
      await tx.$queryRaw`SELECT id FROM organization_members WHERE organization_id = ${t.orgId}::uuid AND role = 'ADMIN' FOR UPDATE`;
      if (m.role === 'ADMIN' && role !== 'ADMIN' && (await tx.organizationMember.count({ where: { organizationId: t.orgId, role: 'ADMIN' } })) <= 1) {
        throw ApiException.badRequest('An organization must keep at least one admin');
      }
      const updated = await tx.organizationMember.update({ where: { id: m.id }, data: { role } });
      const user = await tx.user.findUnique({ where: { id: m.userId }, select: { email: true, fullName: true } });
      await this.audit.record(t, 'MEMBER_ROLE_CHANGED', 'MEMBER', m.id, `${user ? user.email : m.userId} -> ${role}`, tx);
      return toMemberDto(updated, user);
    });
    await this.memberships.evict(t.orgId, result.userId);
    return result;
  }

  async removeMember(t: Tenant, memberId: string) {
    const userId = await this.prisma.$transaction(async (tx) => {
      const m = await tx.organizationMember.findFirst({ where: { id: memberId, organizationId: t.orgId } });
      if (!m) throw ApiException.notFound('Member');
      await tx.$queryRaw`SELECT id FROM organization_members WHERE organization_id = ${t.orgId}::uuid AND role = 'ADMIN' FOR UPDATE`;
      if (m.role === 'ADMIN' && (await tx.organizationMember.count({ where: { organizationId: t.orgId, role: 'ADMIN' } })) <= 1) {
        throw ApiException.badRequest('An organization must keep at least one admin');
      }
      await tx.organizationMember.delete({ where: { id: m.id } });
      await this.audit.record(t, 'MEMBER_REMOVED', 'MEMBER', m.id, m.userId, tx);
      return m.userId;
    });
    await this.memberships.evict(t.orgId, userId);
  }

  async createApiKey(t: Tenant, req: { name: string; role: Role }) {
    const secret = `so_${randomToken(30)}`;
    const key = await this.prisma.$transaction(async (tx) => {
      const k = await tx.apiKey.create({
        data: {
          organizationId: t.orgId,
          name: req.name.trim(),
          prefix: secret.substring(0, 10),
          keyHash: sha256Hex(secret),
          role: req.role,
          createdBy: t.userId,
          createdAt: new Date(),
        },
      });
      await this.audit.record(t, 'API_KEY_CREATED', 'API_KEY', k.id, `${k.name} (${k.role})`, tx);
      return k;
    });
    return { key: toApiKeyDto(key), secret };
  }

  async listApiKeys(t: Tenant): Promise<ApiKeyDto[]> {
    const keys = await this.prisma.apiKey.findMany({ where: { organizationId: t.orgId }, orderBy: { createdAt: 'desc' } });
    return keys.map(toApiKeyDto);
  }

  async revokeApiKey(t: Tenant, keyId: string) {
    await this.prisma.$transaction(async (tx) => {
      const key = await tx.apiKey.findFirst({ where: { id: keyId, organizationId: t.orgId } });
      if (!key) throw ApiException.notFound('API key');
      if (key.revokedAt === null) await tx.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
      await this.audit.record(t, 'API_KEY_REVOKED', 'API_KEY', key.id, key.name, tx);
    });
  }

  private async load(db: Db | Tx, orgId: string) {
    const org = await db.organization.findUnique({ where: { id: orgId } });
    if (!org) throw ApiException.notFound('Organization');
    return org;
  }
}

function toOrgDto(o: { id: string; name: string; slug: string; checkRetentionDays: number; createdAt: Date }, role: Role | null): OrganizationDto {
  return { id: o.id, name: o.name, slug: o.slug, checkRetentionDays: o.checkRetentionDays, role, createdAt: o.createdAt };
}

function toMemberDto(
  m: { id: string; userId: string; role: string; createdAt: Date },
  u: { email: string; fullName: string } | null,
): MemberDto {
  return { id: m.id, userId: m.userId, email: u?.email ?? null, fullName: u?.fullName ?? null, role: m.role as Role, joinedAt: m.createdAt };
}

function toInvitationDto(i: { id: string; email: string; role: string; status: string; expiresAt: Date; createdAt: Date }): InvitationDto {
  return { id: i.id, email: i.email, role: i.role as Role, status: i.status, expiresAt: i.expiresAt, createdAt: i.createdAt };
}

function toApiKeyDto(k: {
  id: string;
  name: string;
  prefix: string;
  role: string;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}): ApiKeyDto {
  return { id: k.id, name: k.name, prefix: k.prefix, role: k.role as Role, lastUsedAt: k.lastUsedAt, revokedAt: k.revokedAt, createdAt: k.createdAt };
}
