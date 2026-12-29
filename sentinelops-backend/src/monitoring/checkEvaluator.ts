import { JSONPath } from 'jsonpath-plus';
import type { FailureType } from './failure.js';
import type { ProbeResponse } from './safeHttpClient.js';
import { StatusCodeMatcher } from './statusCodes.js';

export type CheckResult = 'SUCCESS' | 'DEGRADED' | 'FAILURE';

/** Evaluated result of one health check attempt. */
export interface CheckOutcome {
  result: CheckResult;
  failureType: FailureType | null;
  message: string | null;
  httpStatus: number | null;
  responseTimeMs: number | null;
  responseSize: number | null;
}

export const isFailure = (o: CheckOutcome) => o.result === 'FAILURE';

export function failureOutcome(type: FailureType, message: string): CheckOutcome {
  return { result: 'FAILURE', failureType: type, message, httpStatus: null, responseTimeMs: null, responseSize: null };
}

/** The monitor fields that drive evaluation. */
export interface Expectations {
  httpMethod: string;
  expectedStatusCodes: string;
  expectedBodyContains: string | null;
  expectedJsonPath: string | null;
  expectedJsonValue: string | null;
  maxResponseTimeMs: number;
}

const blank = (s: string | null | undefined): s is null | undefined | '' => s == null || s.trim() === '';

/** Compares a probe response with the monitor's expectations. Pure function (port of the Java CheckEvaluator). */
export function evaluate(m: Expectations, resp: ProbeResponse): CheckOutcome {
  const status = resp.status;
  const ms = resp.elapsedMs;
  const size = resp.sizeBytes;
  const out = (result: CheckResult, failureType: FailureType | null, message: string | null): CheckOutcome => ({
    result,
    failureType,
    message,
    httpStatus: status,
    responseTimeMs: ms,
    responseSize: size,
  });
  if (!StatusCodeMatcher.parse(m.expectedStatusCodes).matches(status)) {
    if (status >= 500) return out('FAILURE', 'HTTP_5XX', `HTTP ${status} server error`);
    const detail = status >= 300 && status < 400 && resp.redirectLocation != null ? ' (redirect not followed)' : '';
    return out('FAILURE', 'UNEXPECTED_STATUS', `Unexpected HTTP ${status}, expected ${m.expectedStatusCodes}${detail}`);
  }
  if (m.httpMethod !== 'HEAD') {
    const body = resp.body ?? '';
    if (!blank(m.expectedBodyContains) && !body.includes(m.expectedBodyContains)) {
      return out('FAILURE', 'UNEXPECTED_BODY', 'Response body does not contain the expected text');
    }
    if (!blank(m.expectedJsonPath)) {
      const json = evaluateJson(m, body);
      if (json) return out('FAILURE', json.type, json.message);
    }
  }
  if (ms > m.maxResponseTimeMs) {
    return out('DEGRADED', 'HIGH_LATENCY', `Response time ${ms} ms exceeded threshold of ${m.maxResponseTimeMs} ms`);
  }
  return out('SUCCESS', null, null);
}

/** A path is "definite" (Jayway semantics) when it can only ever select one node. */
function isDefinite(path: string): boolean {
  return !/\.\.|\*|\[\?|\[[^\]]*[,:][^\]]*\]/.test(path);
}

/** Java String.valueOf of a json-smart value: strings as-is, containers as compact JSON. */
function stringValue(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function evaluateJson(m: Expectations, body: string): { type: FailureType; message: string } | null {
  const path = m.expectedJsonPath!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body); // strict: HTML or trailing garbage is not JSON
  } catch {
    return { type: 'MALFORMED_RESPONSE', message: 'Response is not valid JSON' };
  }
  let value: unknown;
  try {
    // eval: 'safe' uses jsonpath-plus' sandboxed filter evaluator (no JavaScript eval of tenant input).
    const matches = JSONPath({ path, json: parsed as object, wrap: true, eval: 'safe' }) as unknown[];
    if (isDefinite(path)) {
      if (matches.length === 0) return { type: 'RESPONSE_VALIDATION', message: `JSON path ${path} not found` };
      value = matches[0];
    } else {
      value = matches;
    }
  } catch {
    return { type: 'RESPONSE_VALIDATION', message: 'Invalid JSON path' };
  }
  const expected = m.expectedJsonValue;
  if (!blank(expected) && stringValue(value) !== expected) {
    return {
      type: 'RESPONSE_VALIDATION',
      message: `JSON path ${path} was '${truncate(stringValue(value))}', expected '${expected}'`,
    };
  }
  return null;
}

function truncate(s: string): string {
  return s.length > 60 ? `${s.substring(0, 60)}…` : s;
}
