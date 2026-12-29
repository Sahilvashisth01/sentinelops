import type { AuthResponse } from '@/types';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public errors?: { field: string; message: string }[],
  ) {
    super(message);
  }
}

type Listener = () => void;

/**
 * Session state lives in memory only. The refresh token is an HttpOnly cookie the browser sends to
 * /api/auth/refresh; the short-lived access token is never persisted to storage.
 */
class Session {
  accessToken: string | null = null;
  orgId: string | null = localStorage.getItem('so.org');
  private listeners = new Set<Listener>();
  private refreshing: Promise<AuthResponse | null> | null = null;

  setOrg(id: string | null) {
    this.orgId = id;
    if (id) localStorage.setItem('so.org', id);
    else localStorage.removeItem('so.org');
  }

  onExpired(l: Listener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  expire() {
    this.accessToken = null;
    this.listeners.forEach((l) => l());
  }

  /** Single-flight refresh so concurrent 401s never trigger refresh-token reuse detection. */
  refresh(): Promise<AuthResponse | null> {
    if (!this.refreshing) {
      this.refreshing = fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
        .then(async (r) => {
          if (!r.ok) return null;
          const data = (await r.json()) as AuthResponse;
          this.accessToken = data.accessToken;
          return data;
        })
        .catch(() => null)
        .finally(() => {
          setTimeout(() => (this.refreshing = null), 0);
        });
    }
    return this.refreshing;
  }
}

export const session = new Session();

interface RequestOptions {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  org?: boolean;
  raw?: boolean;
}

function buildUrl(path: string, query?: RequestOptions['query']) {
  const url = new URL(path, window.location.origin);
  if (query) {
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    });
  }
  return url.pathname + url.search;
}

export async function request<T>(path: string, opts: RequestOptions = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (session.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
  if (opts.org !== false && session.orgId) headers['X-Organization-Id'] = session.orgId;

  const res = await fetch(buildUrl(path, opts.query), {
    method: opts.method ?? 'GET',
    headers,
    credentials: 'include',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  if (res.status === 401 && !retried && !path.startsWith('/api/auth/')) {
    const refreshed = await session.refresh();
    if (refreshed) return request<T>(path, opts, true);
    session.expire();
  }
  if (!res.ok) {
    let body: { code?: string; message?: string; errors?: { field: string; message: string }[] } = {};
    try {
      body = await res.json();
    } catch {
      /* non-JSON error */
    }
    throw new ApiError(res.status, body.code ?? 'ERROR', body.message ?? `Request failed (${res.status})`, body.errors);
  }
  if (opts.raw) return (await res.text()) as unknown as T;
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const api = {
  get: <T>(path: string, query?: RequestOptions['query']) => request<T>(path, { query }),
  post: <T>(path: string, body?: unknown, query?: RequestOptions['query']) => request<T>(path, { method: 'POST', body, query }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body }),
  del: <T = void>(path: string) => request<T>(path, { method: 'DELETE' }),
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.errors?.length) return e.errors.map((x) => `${x.field}: ${x.message}`).join('; ');
    return e.message;
  }
  if (e instanceof Error) return e.message;
  return 'Something went wrong';
}
