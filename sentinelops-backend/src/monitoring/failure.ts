import { SsrfBlockedError } from '../security/ssrf.js';

/** Failure taxonomy (same constants, labels and root-cause categories as the Java FailureType enum). */
export const FAILURE_TYPES = {
  HTTP_5XX: 'Server error',
  UNEXPECTED_STATUS: 'Unexpected HTTP status',
  CONNECTION_REFUSED: 'Connection refused',
  CONNECTION_TIMEOUT: 'Connection timeout',
  CONNECTION_RESET: 'Connection reset',
  DNS_FAILURE: 'DNS resolution failure',
  TLS_ERROR: 'TLS/SSL error',
  TIMEOUT: 'Request timeout',
  RESPONSE_VALIDATION: 'Response validation failed',
  UNEXPECTED_BODY: 'Unexpected response body',
  MALFORMED_RESPONSE: 'Malformed response',
  HIGH_LATENCY: 'Excessive latency',
  RESPONSE_TOO_LARGE: 'Response too large',
  BLOCKED_TARGET: 'Target blocked by SSRF policy',
  UNKNOWN: 'Unknown error',
} as const;
export type FailureType = keyof typeof FAILURE_TYPES;

export function failureLabel(t: FailureType): string {
  return FAILURE_TYPES[t];
}

/** Broad root-cause category used for incident reporting. */
export function rootCauseCategory(t: FailureType): string {
  switch (t) {
    case 'HTTP_5XX':
    case 'UNEXPECTED_STATUS':
      return 'APPLICATION';
    case 'CONNECTION_REFUSED':
    case 'CONNECTION_TIMEOUT':
    case 'CONNECTION_RESET':
    case 'TIMEOUT':
      return 'NETWORK';
    case 'DNS_FAILURE':
      return 'DNS';
    case 'TLS_ERROR':
      return 'TLS';
    case 'RESPONSE_VALIDATION':
    case 'UNEXPECTED_BODY':
    case 'MALFORMED_RESPONSE':
    case 'RESPONSE_TOO_LARGE':
      return 'CONTENT';
    case 'HIGH_LATENCY':
      return 'PERFORMANCE';
    case 'BLOCKED_TARGET':
      return 'CONFIGURATION';
    case 'UNKNOWN':
      return 'UNKNOWN';
  }
}

export class ResponseTooLargeError extends Error {
  constructor(limit: number) {
    super(`Response exceeded ${limit} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

/** Whole-request deadline (monitor timeoutMs) elapsed. */
export class RequestTimeoutError extends Error {
  constructor() {
    super('timeout');
    this.name = 'RequestTimeoutError';
  }
}

/** TCP connect did not complete within the configured connect timeout. */
export class ConnectTimeoutError extends Error {
  readonly code = 'ECONNECTTIMEOUT';
  constructor(ms: number) {
    super(`connect timed out after ${ms} ms`);
    this.name = 'ConnectTimeoutError';
  }
}

export interface Classification {
  type: FailureType;
  message: string;
}

const TLS_CODES = new Set([
  'EPROTO',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
]);

/**
 * Maps low-level Node/axios errors to failure types with sanitized, user-safe messages
 * (Node equivalent of the Java FailureClassifier, which walked the exception cause chain).
 */
export function classify(error: unknown): Classification {
  const seen = new Set<unknown>();
  for (let e: unknown = error; e != null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if (e instanceof SsrfBlockedError) return { type: 'BLOCKED_TARGET', message: sanitize(e.message) ?? 'Blocked' };
    if (e instanceof ResponseTooLargeError) return { type: 'RESPONSE_TOO_LARGE', message: e.message };
    if (e instanceof ConnectTimeoutError) return { type: 'CONNECTION_TIMEOUT', message: 'Connection timed out' };
    if (e instanceof RequestTimeoutError) return { type: 'TIMEOUT', message: 'Request timed out' };
    const code = typeof (e as { code?: unknown }).code === 'string' ? ((e as { code: string }).code) : '';
    const msg = e instanceof Error ? e.message : '';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL' || code === 'EAI_NODATA' || code === 'EAI_NONAME') {
      return { type: 'DNS_FAILURE', message: 'Host name could not be resolved' };
    }
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return { type: 'CONNECTION_TIMEOUT', message: 'No route to host' };
    if (code === 'ECONNREFUSED') return { type: 'CONNECTION_REFUSED', message: 'Connection refused' };
    if (TLS_CODES.has(code) || code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || /\b(ssl|tls)\b/i.test(msg) && code !== 'ECONNRESET') {
      return { type: 'TLS_ERROR', message: `TLS handshake failed: ${sanitize(msg || code)}` };
    }
    if (code === 'ETIMEDOUT' || code === 'ECONNABORTED' || code === 'ERR_CANCELED') return { type: 'TIMEOUT', message: 'Request timed out' };
    if (code === 'ERR_STREAM_PREMATURE_CLOSE' || /socket hang up/i.test(msg)) {
      return { type: 'CONNECTION_RESET', message: 'Connection closed prematurely' };
    }
    if (code === 'ECONNRESET' || code === 'EPIPE' || /reset/i.test(msg)) return { type: 'CONNECTION_RESET', message: 'Connection reset by peer' };
    if (code === 'HPE_INVALID_CONSTANT' || code.startsWith('HPE_') || code === 'Z_DATA_ERROR' || code === 'ERR_BAD_RESPONSE') {
      return { type: 'MALFORMED_RESPONSE', message: 'Malformed HTTP response' };
    }
  }
  const name = error instanceof Error ? error.name : typeof error;
  return { type: 'UNKNOWN', message: `Request failed: ${name}` };
}

/** Removes anything that could leak secrets (query strings, credential-like fragments) and bounds the length. */
export function sanitize(message: string | null | undefined): string | null {
  if (message == null) return null;
  const m = message
    .replace(/(authorization|token|apikey|api_key|password|secret)\s*[=:]\s*\S+/gi, '$1=***')
    .replace(/\?\S*/g, '?***')
    .replace(/[\r\n\t]/g, ' ');
  return m.length > 300 ? m.substring(0, 300) : m;
}
