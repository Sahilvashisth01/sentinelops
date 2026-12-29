import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { UUID_RE } from '../http/validation.js';
import { userPrincipal, type AuthUser } from './principal.js';

const ISSUER = 'sentinelops';

/** Issues and validates short-lived HS256 access tokens (claims identical to the former jjwt implementation). */
export class JwtService {
  private readonly secret: Buffer;

  constructor(
    secret: string,
    readonly accessTtlMs: number,
  ) {
    this.secret = Buffer.from(secret, 'utf8');
    if (this.secret.length < 32) throw new Error('JWT_SECRET must be at least 32 bytes');
  }

  issueAccessToken(userId: string, email: string): string {
    // `iat_ms`: millisecond issue time so a revocation ("tokens before T") never hits a token issued just after it.
    return jwt.sign({ email, typ: 'access', iat_ms: Date.now() }, this.secret, {
      algorithm: 'HS256',
      issuer: ISSUER,
      subject: userId,
      jwtid: randomUUID(),
      expiresIn: Math.floor(this.accessTtlMs / 1000),
    });
  }

  accessTtlSeconds(): number {
    return Math.floor(this.accessTtlMs / 1000);
  }

  /** Principal for a valid, unexpired access token; null for anything else (wrong alg, issuer, type, signature). */
  parse(token: string): AuthUser | null {
    return this.verify(token)?.user ?? null;
  }

  /** Like {@link parse}, plus the token's expiry (WebSocket sessions end when their token expires). */
  verify(token: string): { user: AuthUser; expiresAt: Date; issuedAtMs: number } | null {
    try {
      const claims = jwt.verify(token, this.secret, { algorithms: ['HS256'], issuer: ISSUER }) as jwt.JwtPayload;
      if (claims.typ !== 'access' || typeof claims.sub !== 'string' || !UUID_RE.test(claims.sub)) return null;
      if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') return null;
      return { user: userPrincipal(claims.sub.toLowerCase(), typeof claims.email === 'string' ? claims.email : ''), expiresAt: new Date(claims.exp * 1000), issuedAtMs: typeof claims.iat_ms === 'number' ? claims.iat_ms : claims.iat * 1000 };
    } catch {
      return null;
    }
  }
}
