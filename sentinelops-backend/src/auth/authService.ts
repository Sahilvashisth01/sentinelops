import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../config/prisma.js';
import { getLogger } from '../config/logger.js';
import { ApiException } from '../common/errors.js';
import { randomToken, sha256Hex } from '../common/hashing.js';
import type { AuditService } from '../audit/auditService.js';
import { findUserByEmail, type OrganizationService } from '../organization/organizationService.js';
import type { MembershipLookup } from '../security/tenant.js';
import type { LoginThrottle } from '../security/loginThrottle.js';
import type { SessionRevocations } from '../security/sessionRevocations.js';
import type { JwtService } from '../security/jwt.js';
import type { AccountMailer } from './accountMailer.js';
import type { PasswordHasher } from './passwords.js';

const log = getLogger('auth');
const HOUR_MS = 3_600_000;

export interface UserDto {
  id: string;
  email: string;
  fullName: string;
  emailVerified: boolean;
  theme: string;
  notifyEmail: boolean;
  notifyInApp: boolean;
  createdAt: Date;
}

export interface AuthResponse {
  accessToken: string;
  expiresIn: number;
  user: UserDto;
  defaultOrganizationId: string | null;
}

export interface MessageResponse {
  message: string;
  devToken?: string | null;
}

export interface Session {
  response: AuthResponse;
  refreshToken: string;
  refreshTokenId: string;
  refreshTtlMs: number;
}

interface UserRow {
  id: string;
  email: string;
  fullName: string;
  emailVerified: boolean;
  theme: string;
  notifyEmail: boolean;
  notifyInApp: boolean;
  createdAt: Date;
}

export function toUserDto(u: UserRow): UserDto {
  return {
    id: u.id,
    email: u.email,
    fullName: u.fullName,
    emailVerified: u.emailVerified,
    theme: u.theme,
    notifyEmail: u.notifyEmail,
    notifyInApp: u.notifyInApp,
    createdAt: u.createdAt,
  };
}

interface ClientInfo {
  userAgent?: string;
  ip?: string;
}

interface RefreshTokenRow {
  id: string;
  user_id: string;
  family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
}

export class AuthService {
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: Db,
    private readonly passwords: PasswordHasher,
    private readonly jwt: JwtService,
    private readonly organizations: OrganizationService,
    private readonly memberships: MembershipLookup,
    private readonly audit: AuditService,
    private readonly mailer: AccountMailer,
    private readonly opts: { refreshTokenTtlMs: number; exposeDevTokens: boolean },
    private readonly revocations?: SessionRevocations,
    private readonly loginThrottle?: LoginThrottle,
  ) {}

  /** Ends the user's outstanding access tokens too (after the refresh-token change has committed). */
  private async revokeAccessTokens(userId: string): Promise<void> {
    await this.revocations?.revokeAll(userId);
  }

  /** Hash used to equalize response timing for unknown accounts (prevents account enumeration). */
  private dummy(): Promise<string> {
    this.dummyHash ??= this.passwords.hash(randomToken(16));
    return this.dummyHash;
  }

  async register(
    req: { email: string; password: string; fullName: string; organizationName?: string | null; invitationToken?: string | null },
    client: ClientInfo,
  ): Promise<Session> {
    if (await findUserByEmail(this.prisma, req.email)) throw ApiException.conflict('An account with this e-mail already exists');
    const passwordHash = await this.passwords.hash(req.password);
    const verifyToken = randomToken(32);
    const { session, user, orgs } = await this.prisma.$transaction(async (tx) => {
      let user = await tx.user.create({
        data: {
          id: randomUUID(),
          email: req.email.toLowerCase().trim(),
          passwordHash,
          fullName: req.fullName.trim(),
          emailVerifyTokenHash: sha256Hex(verifyToken),
        },
      });
      let defaultOrg: string | null = null;
      const orgs: string[] = [];
      if (req.invitationToken != null && req.invitationToken.trim() !== '') {
        defaultOrg = await this.organizations.acceptInvitation(tx, req.invitationToken, user);
        orgs.push(defaultOrg);
        // The invitation link proves mailbox ownership.
        user = await tx.user.update({ where: { id: user.id }, data: { emailVerified: true, emailVerifyTokenHash: null } });
      }
      if (req.organizationName != null && req.organizationName.trim() !== '') {
        defaultOrg = (await this.organizations.createForUser(tx, req.organizationName, user)).id;
        orgs.push(defaultOrg);
      }
      await this.audit.write(defaultOrg, user.id, user.email, 'USER_REGISTERED', 'USER', user.id, 'Account created', tx);
      const session = await this.startSession(tx, user, defaultOrg, randomUUID(), client);
      return { session, user, orgs };
    });
    for (const o of orgs) await this.memberships.evict(o, user.id);
    if (!user.emailVerified) await this.mailer.sendVerification(user.email, verifyToken);
    return session;
  }

  async login(req: { email: string; password: string }, client: ClientInfo): Promise<Session> {
    if (await this.loginThrottle?.isLocked(req.email)) {
      // Same answer whether or not the account exists, so the lock does not reveal accounts.
      throw new ApiException(429, 'RATE_LIMITED', 'Too many failed sign-in attempts. Try again later.');
    }
    const user = await findUserByEmail(this.prisma, req.email);
    if (!user) {
      await this.passwords.matches(req.password, await this.dummy());
      await this.loginThrottle?.recordFailure(req.email);
      throw ApiException.unauthorized('Invalid e-mail or password');
    }
    if (!(await this.passwords.matches(req.password, user.passwordHash))) {
      await this.audit.write(null, user.id, user.email, 'LOGIN_FAILED', 'USER', user.id, 'Invalid password');
      await this.loginThrottle?.recordFailure(req.email);
      throw ApiException.unauthorized('Invalid e-mail or password');
    }
    await this.loginThrottle?.clear(req.email);
    return this.prisma.$transaction(async (tx) => {
      const u = await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      const defaultOrg = await this.organizations.defaultOrganizationFor(tx, u.id);
      await this.audit.write(defaultOrg, u.id, u.email, 'USER_LOGIN', 'USER', u.id, 'Signed in', tx);
      return this.startSession(tx, u, defaultOrg, randomUUID(), client);
    });
  }

  /**
   * Refresh token rotation with reuse detection: each refresh token is single use. Presenting an already
   * rotated/revoked token revokes the whole token family (likely theft) and forces re-authentication. The
   * revocation commits even though the request fails.
   */
  async refresh(rawToken: string | null | undefined, client: ClientInfo): Promise<Session> {
    if (rawToken == null || rawToken.trim() === '') throw ApiException.unauthorized('Missing refresh token');
    const outcome = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const token = await lockToken(tx, sha256Hex(rawToken));
      if (!token) return { error: 'Invalid refresh token' } as const;
      if (token.revoked_at !== null) {
        const revoked = await tx.refreshToken.updateMany({ where: { familyId: token.family_id, revokedAt: null }, data: { revokedAt: now } });
        log.warn({ userId: token.user_id, revoked: revoked.count }, 'Refresh token reuse detected - token family revoked');
        await this.audit.write(null, token.user_id, null, 'REFRESH_TOKEN_REUSE', 'USER', token.user_id, 'Token family revoked', tx);
        return { error: 'Refresh token reuse detected; please sign in again', revokeUser: token.user_id } as const;
      }
      if (token.expires_at.getTime() <= now.getTime()) return { error: 'Refresh token expired' } as const;
      const user = await tx.user.findUnique({ where: { id: token.user_id } });
      if (!user) return { error: 'Account not found' } as const;
      const session = await this.startSession(tx, user, await this.organizations.defaultOrganizationFor(tx, user.id), token.family_id, client);
      await tx.refreshToken.update({ where: { id: token.id }, data: { revokedAt: now, replacedBy: session.refreshTokenId } });
      return { session } as const;
    });
    if (outcome.error !== undefined) {
      if ('revokeUser' in outcome && outcome.revokeUser) await this.revokeAccessTokens(outcome.revokeUser);
      throw ApiException.unauthorized(outcome.error);
    }
    return outcome.session;
  }

  async logout(rawToken: string | null | undefined): Promise<void> {
    if (rawToken == null || rawToken.trim() === '') return;
    const userId = await this.prisma.$transaction(async (tx) => {
      const t = await lockToken(tx, sha256Hex(rawToken));
      if (!t) return null;
      await tx.refreshToken.updateMany({ where: { familyId: t.family_id, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.write(null, t.user_id, null, 'USER_LOGOUT', 'USER', t.user_id, 'Signed out', tx);
      return t.user_id;
    });
    if (userId) await this.revokeAccessTokens(userId);
  }

  async forgotPassword(email: string): Promise<MessageResponse> {
    const generic = 'If an account exists for this e-mail, a reset link has been sent';
    const user = await findUserByEmail(this.prisma, email);
    if (!user) return { message: generic };
    const token = randomToken(32);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordResetTokenHash: sha256Hex(token), passwordResetExpiresAt: new Date(Date.now() + HOUR_MS) },
      });
      await this.audit.write(null, user.id, user.email, 'PASSWORD_RESET_REQUESTED', 'USER', user.id, null, tx);
    });
    await this.mailer.sendPasswordReset(user.email, token);
    return { message: generic, devToken: this.opts.exposeDevTokens ? token : undefined };
  }

  async resetPassword(req: { token: string; password: string }): Promise<void> {
    const user = await this.prisma.user.findFirst({ where: { passwordResetTokenHash: sha256Hex(req.token) } });
    if (!user || user.passwordResetExpiresAt === null || user.passwordResetExpiresAt.getTime() < Date.now()) {
      throw ApiException.badRequest('Invalid or expired reset token');
    }
    const passwordHash = await this.passwords.hash(req.password);
    await this.prisma.$transaction(async (tx) => {
      // Consume the token atomically: a concurrent reset with the same token finds nothing to update.
      const consumed = await tx.user.updateMany({
        where: { id: user.id, passwordResetTokenHash: sha256Hex(req.token) },
        data: { passwordHash, passwordResetTokenHash: null, passwordResetExpiresAt: null },
      });
      if (consumed.count === 0) throw ApiException.badRequest('Invalid or expired reset token');
      await tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.write(null, user.id, user.email, 'PASSWORD_RESET', 'USER', user.id, 'All sessions revoked', tx);
    });
    await this.revokeAccessTokens(user.id);
  }

  async verifyEmail(token: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findFirst({ where: { emailVerifyTokenHash: sha256Hex(token) } });
      if (!user) throw ApiException.badRequest('Invalid verification token');
      await tx.user.update({ where: { id: user.id }, data: { emailVerified: true, emailVerifyTokenHash: null } });
      await this.audit.write(null, user.id, user.email, 'EMAIL_VERIFIED', 'USER', user.id, null, tx);
    });
  }

  async resendVerification(userId: string): Promise<MessageResponse> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw ApiException.notFound('User');
    if (user.emailVerified) return { message: 'E-mail already verified' };
    const token = randomToken(32);
    await this.prisma.user.update({ where: { id: userId }, data: { emailVerifyTokenHash: sha256Hex(token) } });
    await this.mailer.sendVerification(user.email, token);
    return { message: 'Verification e-mail sent', devToken: this.opts.exposeDevTokens ? token : undefined };
  }

  async me(userId: string): Promise<UserDto> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw ApiException.notFound('User');
    return toUserDto(user);
  }

  async updateProfile(
    userId: string,
    req: { fullName: string; theme?: string | null; notifyEmail?: boolean | null; notifyInApp?: boolean | null },
  ): Promise<UserDto> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUnique({ where: { id: userId } });
      if (!existing) throw ApiException.notFound('User');
      const user = await tx.user.update({
        where: { id: userId },
        data: {
          fullName: req.fullName.trim(),
          ...(req.theme != null ? { theme: req.theme } : {}),
          ...(req.notifyEmail != null ? { notifyEmail: req.notifyEmail } : {}),
          ...(req.notifyInApp != null ? { notifyInApp: req.notifyInApp } : {}),
        },
      });
      await this.audit.write(null, user.id, user.email, 'PROFILE_UPDATED', 'USER', user.id, null, tx);
      return toUserDto(user);
    });
  }

  async changePassword(userId: string, req: { currentPassword: string; newPassword: string }): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw ApiException.notFound('User');
    if (!(await this.passwords.matches(req.currentPassword, user.passwordHash))) {
      throw ApiException.badRequest('Current password is incorrect');
    }
    const passwordHash = await this.passwords.hash(req.newPassword);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.write(null, user.id, user.email, 'PASSWORD_CHANGED', 'USER', user.id, 'All sessions revoked', tx);
    });
    await this.revokeAccessTokens(user.id);
  }

  private async startSession(tx: Tx, user: UserRow, defaultOrg: string | null, familyId: string, client: ClientInfo): Promise<Session> {
    const raw = randomToken(48);
    const createdAt = new Date();
    const rt = await tx.refreshToken.create({
      data: {
        id: randomUUID(),
        userId: user.id,
        tokenHash: sha256Hex(raw),
        familyId,
        createdAt,
        expiresAt: new Date(createdAt.getTime() + this.opts.refreshTokenTtlMs),
        userAgent: client.userAgent ? client.userAgent.substring(0, 255) : null,
        ipAddress: client.ip ?? null,
      },
    });
    return {
      response: {
        accessToken: this.jwt.issueAccessToken(user.id, user.email),
        expiresIn: this.jwt.accessTtlSeconds(),
        user: toUserDto(user),
        defaultOrganizationId: defaultOrg,
      },
      refreshToken: raw,
      refreshTokenId: rt.id,
      refreshTtlMs: this.opts.refreshTokenTtlMs,
    };
  }
}

async function lockToken(tx: Tx, tokenHash: string): Promise<RefreshTokenRow | undefined> {
  const rows = await tx.$queryRaw<RefreshTokenRow[]>`
    SELECT id::text AS id, user_id::text AS user_id, family_id::text AS family_id, expires_at, revoked_at
      FROM refresh_tokens WHERE token_hash = ${tokenHash} FOR UPDATE`;
  return rows[0];
}
