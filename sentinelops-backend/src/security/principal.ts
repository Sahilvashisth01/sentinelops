import type { Role } from '../db/enums.js';
import { ROLES } from '../db/enums.js';
import { ApiException } from '../common/errors.js';
import type { Request } from 'express';

/**
 * Authenticated principal: a human user (userId set) or an organization API key (apiKeyOrgId + apiKeyRole set,
 * userId null). `label` is the e-mail for users and `api-key:<id>` for keys (used for audit and rate limiting).
 */
export interface AuthUser {
  userId: string | null;
  email: string;
  apiKeyId?: string;
  apiKeyOrgId?: string;
  apiKeyRole?: Role;
}

export const userPrincipal = (userId: string, email: string): AuthUser => ({ userId, email });
export const apiKeyPrincipal = (keyId: string, orgId: string, role: Role): AuthUser => ({
  userId: null,
  email: `api-key:${keyId}`,
  apiKeyId: keyId,
  apiKeyOrgId: orgId,
  apiKeyRole: role,
});

export const isApiKey = (u: AuthUser) => u.apiKeyId !== undefined;
export const label = (u: AuthUser) => u.email;

/** The verified organization context of the current request. */
export interface Tenant {
  orgId: string;
  /** null when the caller is an API key. */
  userId: string | null;
  role: Role;
  actorLabel: string;
}

export function roleAtLeast(role: Role, required: Role): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(required);
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthUser;
  }
}

/** CurrentUser.get(): any authenticated principal. */
export function currentUser(req: Request): AuthUser {
  if (!req.auth) throw ApiException.unauthorized('Authentication required');
  return req.auth;
}

/** CurrentUser.human(): API keys cannot manage accounts. */
export function humanUser(req: Request): AuthUser & { userId: string } {
  const u = currentUser(req);
  if (isApiKey(u) || u.userId === null) throw ApiException.forbidden('This operation requires a user session');
  return u as AuthUser & { userId: string };
}
