import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-request (or per-job) diagnostic context; the Node equivalent of SLF4J's MDC. */
export interface RequestContext {
  correlationId: string;
  userId?: string;
  orgId?: string;
  /** Client address of the HTTP request (recorded in audit logs). */
  ip?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}
