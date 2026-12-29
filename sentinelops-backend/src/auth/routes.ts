import type { Request, Response } from 'express';
import { ApiRouter } from '../http/router.js';
import { notBlank, object, optBool, optString, parseBody, parseOptionalBody } from '../http/validation.js';
import { humanUser } from '../security/principal.js';
import type { AuthService, Session } from './authService.js';

export const REFRESH_COOKIE = 'so_refresh';
export const PASSWORD_RULE = /^(?=.*[A-Za-z])(?=.*\d).{10,128}$/;
export const PASSWORD_MESSAGE = 'must be 10-128 characters and contain letters and digits';

const password = () => notBlank({ pattern: PASSWORD_RULE, patternMessage: PASSWORD_MESSAGE });

export const RegisterRequest = object({
  email: notBlank({ email: true, max: 320 }),
  password: password(),
  fullName: notBlank({ max: 120 }),
  organizationName: optString({ max: 120 }),
  invitationToken: optString({ max: 100 }),
});
export const LoginRequest = object({ email: notBlank({ email: true }), password: notBlank({ max: 128 }) });
export const RefreshRequest = object({ refreshToken: optString() });
export const ForgotPasswordRequest = object({ email: notBlank({ email: true }) });
export const ResetPasswordRequest = object({ token: notBlank({ max: 100 }), password: password() });
export const VerifyEmailRequest = object({ token: notBlank({ max: 100 }) });
export const ChangePasswordRequest = object({ currentPassword: notBlank(), newPassword: password() });
export const UpdateProfileRequest = object({
  fullName: notBlank({ max: 120 }),
  theme: optString({ pattern: /^(dark|light|system)$/ }),
  notifyEmail: optBool(),
  notifyInApp: optBool(),
});

function client(req: Request) {
  return { userAgent: req.get('User-Agent'), ip: req.ip };
}

/** Refresh token travels only in an HttpOnly, SameSite=Strict cookie scoped to /api/auth. */
function setRefreshCookie(req: Request, res: Response, value: string, maxAgeMs: number) {
  res.cookie(REFRESH_COOKIE, value, { httpOnly: true, secure: req.secure, sameSite: 'strict', path: '/api/auth', maxAge: maxAgeMs });
}

function withCookie(req: Request, res: Response, session: Session) {
  setRefreshCookie(req, res, session.refreshToken, session.refreshTtlMs);
  return session.response;
}

function presentedRefreshToken(req: Request): string | null | undefined {
  const cookie = (req.cookies as Record<string, string | undefined> | undefined)?.[REFRESH_COOKIE];
  if (cookie !== undefined) return cookie;
  return parseOptionalBody(RefreshRequest, req.body)?.refreshToken;
}

export function authRoutes(auth: AuthService) {
  const r = new ApiRouter('Authentication');
  r.post('/api/auth/register', async (req, res) => withCookie(req, res, await auth.register(parseBody(RegisterRequest, req.body), client(req))), {
    status: 201,
    public: true,
    body: RegisterRequest,
    summary: 'Register a user, optionally creating an organization or accepting an invitation',
  });
  r.post('/api/auth/login', async (req, res) => withCookie(req, res, await auth.login(parseBody(LoginRequest, req.body), client(req))), {
    public: true,
    body: LoginRequest,
  });
  r.post('/api/auth/refresh', async (req, res) => withCookie(req, res, await auth.refresh(presentedRefreshToken(req), client(req))), {
    public: true,
    body: RefreshRequest,
    summary: 'Rotate the refresh token (cookie or body) and issue a new access token',
  });
  r.post(
    '/api/auth/logout',
    async (req, res) => {
      await auth.logout(presentedRefreshToken(req));
      setRefreshCookie(req, res, '', 0);
    },
    { status: 204, public: true, body: RefreshRequest },
  );
  r.post('/api/auth/forgot-password', (req) => auth.forgotPassword(parseBody(ForgotPasswordRequest, req.body).email), {
    public: true,
    body: ForgotPasswordRequest,
  });
  r.post(
    '/api/auth/reset-password',
    async (req) => {
      await auth.resetPassword(parseBody(ResetPasswordRequest, req.body));
      return { message: 'Password updated. Please sign in.' };
    },
    { public: true, body: ResetPasswordRequest },
  );
  r.post(
    '/api/auth/verify-email',
    async (req) => {
      await auth.verifyEmail(parseBody(VerifyEmailRequest, req.body).token);
      return { message: 'E-mail verified' };
    },
    { public: true, body: VerifyEmailRequest },
  );
  r.post('/api/auth/resend-verification', (req) => auth.resendVerification(humanUser(req).userId));
  r.get('/api/auth/me', (req) => auth.me(humanUser(req).userId));
  r.put('/api/auth/me', (req) => auth.updateProfile(humanUser(req).userId, parseBody(UpdateProfileRequest, req.body)), {
    body: UpdateProfileRequest,
  });
  r.post('/api/auth/change-password', (req) => auth.changePassword(humanUser(req).userId, parseBody(ChangePasswordRequest, req.body)), {
    status: 204,
    body: ChangePasswordRequest,
  });
  return r.build();
}
