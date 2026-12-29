import type { RequestHandler } from 'express';
import type { Db } from '../config/prisma.js';
import { currentContext } from '../config/context.js';
import { getLogger } from '../config/logger.js';
import { sha256Hex } from '../common/hashing.js';
import type { Role } from '../db/enums.js';
import type { JwtService } from './jwt.js';
import { apiKeyPrincipal } from './principal.js';
import type { SessionRevocations } from './sessionRevocations.js';

const log = getLogger('security');

/** Authenticates via `Authorization: Bearer <jwt>` or `X-API-Key: so_...`; never rejects by itself. */
export function authenticate(jwt: JwtService, prisma: Db, revocations?: SessionRevocations): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get('Authorization');
    if (header !== undefined && header.startsWith('Bearer ')) {
      const verified = jwt.verify(header.substring(7).trim());
      if (verified && !(revocations && verified.user.userId && (await revocations.isRevoked(verified.user.userId, verified.issuedAtMs)))) {
        req.auth = verified.user;
      }
    } else {
      const apiKey = req.get('X-API-Key');
      if (apiKey !== undefined && apiKey.startsWith('so_') && apiKey.length < 100) {
        const key = await prisma.apiKey.findFirst({ where: { keyHash: sha256Hex(apiKey), revokedAt: null } });
        if (key) {
          req.auth = apiKeyPrincipal(key.id, key.organizationId, key.role as Role);
          // lastUsedAt is informational; never fail the request because of it.
          prisma.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch((e: unknown) => {
            log.debug({ err: e }, 'Could not record API key usage');
          });
        }
      }
    }
    const ctx = currentContext();
    if (ctx && req.auth?.userId) ctx.userId = req.auth.userId;
    next();
  };
}

/** Paths reachable without authentication (mirrors the former Spring Security permitAll list). */
const PUBLIC_AUTH = new Set([
  '/api/auth/register',
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/verify-email',
]);

export function isPublicPath(path: string): boolean {
  return (
    PUBLIC_AUTH.has(path) ||
    path.startsWith('/api/public/') ||
    path === '/ws' ||
    path.startsWith('/ws/') ||
    path === '/v3/api-docs' ||
    path.startsWith('/v3/api-docs/') ||
    path === '/swagger-ui.html' ||
    path.startsWith('/swagger-ui/')
  );
}

const UNAUTHORIZED = '{"status":401,"code":"UNAUTHORIZED","message":"Authentication required"}';
const FORBIDDEN = '{"status":403,"code":"FORBIDDEN","message":"Access denied"}';

/**
 * Access rules: public paths pass, `/api/**` requires an authenticated principal, everything else is denied
 * (401 for anonymous callers, 403 for authenticated ones) - the same outcome as the former `denyAll()`.
 */
export const authorize: RequestHandler = (req, res, next) => {
  // Operational endpoints have their own (basic auth) protection, like the former separate actuator filter chain.
  if (req.method === 'OPTIONS' || isPublicPath(req.path) || req.path === '/actuator' || req.path.startsWith('/actuator/')) return next();
  if (req.path.startsWith('/api/') || req.path === '/api') {
    if (req.auth) return next();
    res.status(401).type('application/json').send(UNAUTHORIZED);
    return;
  }
  if (req.auth) {
    res.status(403).type('application/json').send(FORBIDDEN);
    return;
  }
  res.status(401).type('application/json').send(UNAUTHORIZED);
};
