import * as React from 'react';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { AppRoutes } from '@/app/routes';
import { session } from '@/api/client';
import type { Organization, Role, User } from '@/types';

export type Handler = (req: { url: URL; method: string; body: unknown; headers: Record<string, string> }) =>
  { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }> | 'pending';

export interface Call { method: string; path: string; body: unknown; headers: Record<string, string> }

export const ORG_ID = '11111111-1111-1111-1111-111111111111';
export const testUser: User = {
  id: '22222222-2222-2222-2222-222222222222', email: 'ada@example.com', fullName: 'Ada Lovelace', emailVerified: true,
  theme: 'dark', notifyEmail: true, notifyInApp: true, createdAt: '2026-01-01T00:00:00Z',
};
export const org = (role: Role = 'ADMIN'): Organization => ({
  id: ORG_ID, name: 'Acme', slug: 'acme', checkRetentionDays: 30, role, createdAt: '2026-01-01T00:00:00Z',
});

/**
 * Installs a fetch mock that routes "METHOD /path" to handlers (path without query string). Unknown routes return
 * 404 so a missing handler shows up as an error state instead of hanging. Returns the list of calls made.
 */
export function mockApi(routes: Record<string, Handler>, opts: { authenticated?: boolean; role?: Role } = {}) {
  const calls: Call[] = [];
  const authed = opts.authenticated ?? true;
  const all: Record<string, Handler> = {
    'POST /api/auth/refresh': () => (authed
      ? { body: { accessToken: 'test-token', expiresIn: 900, user: testUser, defaultOrganizationId: ORG_ID } }
      : { status: 401, body: { code: 'UNAUTHORIZED', message: 'No session' } }),
    'GET /api/organizations': () => ({ body: [org(opts.role ?? 'ADMIN')] }),
    'GET /api/notifications/inbox': () => ({ body: { items: [], unread: 0 } }),
    ...routes,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ method, path: url.pathname + url.search, body, headers });
    const handler = all[`${method} ${url.pathname}`];
    if (!handler) return new Response(JSON.stringify({ code: 'NOT_FOUND', message: `No mock for ${method} ${url.pathname}` }), { status: 404 });
    const out = await handler({ url, method, body, headers });
    if (out === 'pending') return new Promise<Response>(() => {});
    const status = out.status ?? 200;
    return new Response(status === 204 || out.body === undefined ? null : JSON.stringify(out.body), {
      status, headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

export function renderApp(path: string) {
  session.accessToken = null;
  localStorage.clear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppProviders client={client}><AppRoutes /></AppProviders>
    </MemoryRouter>,
  );
}

export const monitorFixture = {
  id: '33333333-3333-3333-3333-333333333333', name: 'Payments API', description: null, url: 'https://api.example.com/health',
  httpMethod: 'GET', postIsSafe: false, expectedStatusCodes: '200-299', headers: [], requestBody: null, authType: 'NONE',
  authConfigured: false, authHint: null, checkIntervalSeconds: 60, timeoutMs: 10000, expectedBodyContains: null,
  expectedJsonPath: null, expectedJsonValue: null, maxResponseTimeMs: 2000, retryCount: 1, retryDelayMs: 1000,
  followRedirects: false, region: 'default', failureThreshold: 3, recoveryThreshold: 2, degradedThreshold: 3,
  recoveryPolicyId: null, active: true, status: 'UP', flapping: false, consecutiveFailures: 0, consecutiveSuccesses: 5,
  lastFailureType: null, lastCheckedAt: '2026-12-18T10:00:00Z', lastResponseTimeMs: 120, lastStatusCode: 200,
  lastStatusChangeAt: null, nextCheckAt: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
};

export const emptyPage = { content: [], page: 0, size: 25, totalElements: 0, totalPages: 0 };
export { React };
