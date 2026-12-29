import { execSync } from 'node:child_process';
import { expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';

/**
 * Shared helpers for the end-to-end scenarios. They talk to the real stack only: the backend through its public
 * REST API (the same one the UI uses), the demo API that plays the monitored service, and the SMTP sink.
 */
export const TARGET = process.env.E2E_TARGET_URL ?? 'http://127.0.0.1:9090';
export const DEMO_ADMIN = process.env.E2E_DEMO_ADMIN_URL ?? TARGET;
export const ADMIN_TOKEN = process.env.DEMO_ADMIN_TOKEN ?? 'demo-admin-token';
export const SMTP_SINK = process.env.E2E_SMTP_SINK_URL; // e.g. http://localhost:18026 (infra/dev/smtp-sink.mjs)
/** Script that controls the local stack (infra/dev/e2e-stack.sh); scenarios that restart processes need it. */
export const STACK = process.env.E2E_STACK_CMD;
/** The API's own origin (ops endpoints such as /actuator/health are not proxied by the UI server). */
export const API_DIRECT = process.env.E2E_API_URL ?? 'http://localhost:8080';
export const PASSWORD = 'E2ePassword123';

export async function setDemoMode(request: APIRequestContext, mode: 'up' | 'down' | 'slow' | 'error' | 'timeout' | 'badbody') {
  const res = await request.post(`${DEMO_ADMIN}/admin/mode`, { data: { mode }, headers: { 'x-admin-token': ADMIN_TOKEN } });
  expect(res.ok()).toBeTruthy();
}

export function stack(command: string, env: Record<string, string> = {}) {
  if (!STACK) throw new Error('E2E_STACK_CMD is not set');
  execSync(`${STACK} ${command}`, { stdio: 'inherit', env: { ...process.env, ...env } });
}

export interface Account {
  email: string;
  token: string;
  orgId: string;
  userId: string;
}

export async function registerAccount(request: APIRequestContext, label: string, organizationName?: string): Promise<Account> {
  const email = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const res = await request.post('/api/auth/register', {
    data: { email, password: PASSWORD, fullName: `E2E ${label}`, organizationName: organizationName ?? `${label} org ${Date.now()}` },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  return { email, token: body.accessToken, orgId: body.defaultOrganizationId, userId: body.user.id };
}

/** REST calls as an account, scoped to its organization (or another one, to probe isolation). */
export function as(request: APIRequestContext, a: Account, orgId = a.orgId) {
  const headers = { Authorization: `Bearer ${a.token}`, 'X-Organization-Id': orgId };
  return {
    get: (url: string) => request.get(url, { headers }),
    post: (url: string, data?: unknown) => request.post(url, { headers, data: data as object }),
    put: (url: string, data?: unknown) => request.put(url, { headers, data: data as object }),
    delete: (url: string) => request.delete(url, { headers }),
  };
}

export function monitorRequest(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    url: `${TARGET}/health`,
    httpMethod: 'GET',
    checkIntervalSeconds: 10,
    timeoutMs: 3000,
    maxResponseTimeMs: 2000,
    retryCount: 0,
    retryDelayMs: 0,
    failureThreshold: 2,
    recoveryThreshold: 1,
    degradedThreshold: 3,
    ...overrides,
  };
}

/** Signs in through the login form in a fresh browser context. */
export async function signIn(browser: Browser, email: string, path = '/'): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.getByLabel('E-mail', { exact: true }).fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  if (path !== '/') await page.goto(path);
  return page;
}

export async function sinkMessages(request: APIRequestContext): Promise<{ subject: string; to: string[]; body: string }[]> {
  if (!SMTP_SINK) return [];
  const res = await request.get(`${SMTP_SINK}/messages`);
  return res.json();
}

export function rowOf(page: Page, testId: string, text: string) {
  return page.getByTestId(testId).filter({ hasText: text });
}
