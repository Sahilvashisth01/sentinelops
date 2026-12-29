import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { currentContext } from '../config/context.js';
import { getLogger } from '../config/logger.js';
import { ApiException, type ApiErrorBody, type FieldViolation } from '../common/errors.js';

const log = getLogger('http');

export function sendError(req: Request, res: Response, status: number, code: string, message: string, errors?: FieldViolation[]) {
  const body: ApiErrorBody = {
    timestamp: new Date().toISOString(),
    status,
    code,
    message,
    path: req.originalUrl.split('?')[0] ?? req.path,
    correlationId: currentContext()?.correlationId ?? res.getHeader('X-Correlation-Id')?.toString(),
    errors: errors && errors.length ? errors : undefined,
  };
  res.status(status).json(body);
}

export function zodViolations(err: ZodError): FieldViolation[] {
  return err.issues.map((i) => ({ field: i.path.map(String).join('.') || 'body', message: i.message }));
}

/** Postgres SQLSTATEs that represent integrity violations (unique, FK, check, not-null, exclusion). */
const INTEGRITY_STATES = new Set(['23505', '23503', '23514', '23502', '23P01']);

export function integrityViolation(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as { code?: unknown; meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } };
  // Prisma known request errors (unique / FK / constraint) and raw pg driver errors
  if (e.code === 'P2002' || e.code === 'P2003' || e.code === 'P2004' || e.code === 'P2011') return String(e.code);
  if (typeof e.code === 'string' && INTEGRITY_STATES.has(e.code)) return e.code;
  const original = e.meta?.driverAdapterError?.cause?.originalCode;
  if (original && INTEGRITY_STATES.has(original)) return original;
  return undefined;
}

const UNAVAILABLE_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P01', '57P03', '08000', '08003', '08006']);

/** Errors meaning "PostgreSQL is unreachable or out of connections right now" (transient, worth retrying). */
export function databaseUnavailable(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown; errorCode?: unknown; cause?: unknown; meta?: { driverAdapterError?: { cause?: { kind?: string; originalCode?: string } } } };
  if (e.name === 'PrismaClientInitializationError') return true;
  for (const c of [e.code, e.errorCode, e.meta?.driverAdapterError?.cause?.originalCode]) if (typeof c === 'string' && UNAVAILABLE_CODES.has(c)) return true;
  const kind = e.meta?.driverAdapterError?.cause?.kind;
  if (kind === 'DatabaseNotReachable' || kind === 'ConnectionClosed' || kind === 'SocketTimeout' || kind === 'TooManyConnections') return true;
  if (typeof e.message === 'string' && /Can't reach database server|Connection terminated|connection pool|timeout exceeded when trying to connect|ECONNREFUSED/i.test(e.message)) return true;
  return e.cause !== undefined && e.cause !== err && databaseUnavailable(e.cause);
}

/** Converts every error into the consistent, non-leaky JSON error body. Stack traces never reach clients. */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof ApiException) {
    return sendError(req, res, err.status, err.code, err.message, err.errors);
  }
  if (err instanceof ZodError) {
    return sendError(req, res, 400, 'VALIDATION_FAILED', 'Request validation failed', zodViolations(err));
  }
  const e = err as { type?: string; status?: number };
  if (e?.type === 'entity.parse.failed' || e?.type === 'encoding.unsupported' || e?.type === 'charset.unsupported') {
    return sendError(req, res, 400, 'BAD_REQUEST', 'Malformed request');
  }
  if (e?.type === 'entity.too.large') {
    return sendError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  }
  const integrity = integrityViolation(err);
  if (integrity) {
    log.info({ path: req.originalUrl, code: integrity }, 'Data integrity violation');
    return sendError(req, res, 409, 'CONFLICT', 'The request conflicts with existing data');
  }
  if (databaseUnavailable(err)) {
    log.warn({ method: req.method, path: req.originalUrl, err: (err as Error).message?.split('\n').filter(Boolean).pop() }, 'Database unavailable');
    res.set('Retry-After', '5');
    return sendError(req, res, 503, 'SERVICE_UNAVAILABLE', 'Service temporarily unavailable, please retry');
  }
  log.error({ err, method: req.method, path: req.originalUrl }, 'Unhandled error');
  return sendError(req, res, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
};

export const notFoundHandler: RequestHandler = (req, res) => {
  sendError(req, res, 404, 'NOT_FOUND', 'Resource not found');
};
