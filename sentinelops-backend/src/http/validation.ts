import type { Request } from 'express';
import { z, type ZodType } from 'zod';
import { ApiException, type FieldViolation } from '../common/errors.js';

/**
 * Request validation that reproduces the former Bean Validation contract exactly:
 *
 *  - constraint violations -> 400 VALIDATION_FAILED with `errors[{field, message}]` using the Hibernate Validator
 *    default messages ("must not be blank", "size must be between 0 and 120", ...), because the React app shows
 *    them verbatim as "field: message";
 *  - structurally unreadable input (wrong JSON type, bad UUID / enum / timestamp, missing body) -> 400 BAD_REQUEST
 *    "Malformed request", like Jackson's HttpMessageNotReadableException did;
 *  - Java primitive fields (`int`, `boolean`) default to 0 / false when absent, boxed ones stay null.
 */

const MALFORMED = '__MALFORMED__';
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** Close to Hibernate's EmailValidator: dot-atom local part, hostname or IP literal domain. */
const EMAIL_RE =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9a-fA-F:.]+\])$/;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;
const INT_MAX = 2147483647;

export const MSG = {
  notBlank: 'must not be blank',
  notNull: 'must not be null',
  notEmpty: 'must not be empty',
  email: 'must be a well-formed email address',
  size: (min: number, max: number) => `size must be between ${min} and ${max}`,
  min: (n: number | string) => `must be greater than or equal to ${n}`,
  max: (n: number | string) => `must be less than or equal to ${n}`,
  pattern: (re: string) => `must match "${re}"`,
};

/** Error map: absent/null input gets `nullMessage` (if the field is required), anything else is unreadable. */
const typeError = (nullMessage?: string) => (iss: { input?: unknown }) =>
  iss.input === undefined || iss.input === null ? (nullMessage ?? MALFORMED) : MALFORMED;

interface StringRules {
  min?: number;
  max?: number;
  email?: boolean;
  pattern?: RegExp;
  /** Custom message for the pattern; defaults to Hibernate's `must match "regex"`. */
  patternMessage?: string;
}

function stringChecks(rules: StringRules) {
  return (s: string, ctx: z.RefinementCtx) => {
    if ((rules.min !== undefined || rules.max !== undefined) && (s.length < (rules.min ?? 0) || s.length > (rules.max ?? INT_MAX))) {
      ctx.addIssue({ code: 'custom', message: MSG.size(rules.min ?? 0, rules.max ?? INT_MAX) });
    }
    if (rules.email && s !== '' && !EMAIL_RE.test(s)) ctx.addIssue({ code: 'custom', message: MSG.email });
    if (rules.pattern && !rules.pattern.test(s)) {
      ctx.addIssue({ code: 'custom', message: rules.patternMessage ?? MSG.pattern(rules.pattern.source) });
    }
  };
}

/** `@NotBlank` (+ optional @Size/@Email/@Pattern) String. */
export function notBlank(rules: StringRules = {}) {
  return z
    .string({ error: typeError(MSG.notBlank) })
    .superRefine((s, ctx) => {
      if (s.trim() === '') ctx.addIssue({ code: 'custom', message: MSG.notBlank });
      stringChecks(rules)(s, ctx);
    });
}

/** `@NotNull` String with optional rules. */
export function notNullString(rules: StringRules = {}) {
  return z.string({ error: typeError(MSG.notNull) }).superRefine(stringChecks(rules));
}

/** Optional String: constraints only apply when a value is present (Bean Validation semantics). */
export function optString(rules: StringRules = {}) {
  return z.string({ error: typeError() }).superRefine(stringChecks(rules)).nullish();
}

interface IntRules {
  min?: number;
  max?: number;
}

function intChecks(rules: IntRules) {
  return (n: number, ctx: z.RefinementCtx) => {
    if (rules.min !== undefined && n < rules.min) ctx.addIssue({ code: 'custom', message: MSG.min(rules.min) });
    if (rules.max !== undefined && n > rules.max) ctx.addIssue({ code: 'custom', message: MSG.max(rules.max) });
  };
}

/** Jackson coerces numeric strings and integral floats into ints; anything else is unreadable. */
const coerceInt = (v: unknown) => {
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return v;
};
const intBase = (nullMessage?: string) =>
  z.number({ error: typeError(nullMessage) }).refine((n) => Number.isInteger(n) && Math.abs(n) <= INT_MAX, { message: MALFORMED });

/** Java primitive `int`: absent or null means 0. */
export function primInt(rules: IntRules = {}) {
  return z.preprocess((v) => (v === undefined || v === null ? 0 : coerceInt(v)), intBase().superRefine(intChecks(rules)));
}

/** Boxed `Integer`, optional. */
export function optInt(rules: IntRules = {}) {
  return z.preprocess(coerceInt, intBase().superRefine(intChecks(rules)).nullish());
}

/** `@NotNull Integer`. */
export function reqInt(rules: IntRules = {}) {
  return z.preprocess(coerceInt, intBase(MSG.notNull).superRefine(intChecks(rules)));
}

/** Boxed decimal (BigDecimal / Double) with inclusive minimum/maximum given as strings for the messages. */
export function optDecimal(rules: { min?: string; max?: string } = {}) {
  return z
    .preprocess(
      (v) => (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : v),
      z.number({ error: typeError() }).refine(Number.isFinite, { message: MALFORMED }),
    )
    .superRefine((n, ctx) => {
      if (typeof n !== 'number') return;
      if (rules.min !== undefined && n < Number(rules.min)) ctx.addIssue({ code: 'custom', message: MSG.min(rules.min) });
      if (rules.max !== undefined && n > Number(rules.max)) ctx.addIssue({ code: 'custom', message: MSG.max(rules.max) });
    })
    .nullish();
}

const coerceBool = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);

/** Java primitive `boolean`: absent or null means false. */
export function primBool() {
  return z.preprocess((v) => (v === undefined || v === null ? false : coerceBool(v)), z.boolean({ error: typeError() }));
}

/** Boxed `Boolean`, optional. */
export function optBool() {
  return z.preprocess(coerceBool, z.boolean({ error: typeError() }).nullish());
}

export function reqUuid() {
  return z.string({ error: typeError(MSG.notNull) }).regex(UUID_RE, { message: MALFORMED }).transform((s) => s.toLowerCase());
}

export function optUuid() {
  return z
    .string({ error: typeError() })
    .regex(UUID_RE, { message: MALFORMED })
    .transform((s) => s.toLowerCase())
    .nullish();
}

/** Enum values (Java enums are case sensitive; unknown constants are unreadable). */
export function reqEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.enum(values, { error: typeError(MSG.notNull) });
}

export function optEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.enum(values, { error: typeError() }).nullish();
}

function parseInstant(v: unknown): Date | typeof MALFORMED {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v * 1000); // Jackson: epoch seconds
  if (typeof v === 'string' && ISO_INSTANT_RE.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return MALFORMED;
}

export function reqInstant() {
  return z.unknown().optional().transform((v, ctx) => {
    if (v === undefined || v === null) {
      ctx.addIssue({ code: 'custom', message: MSG.notNull });
      return z.NEVER;
    }
    const d = parseInstant(v);
    if (d === MALFORMED) {
      ctx.addIssue({ code: 'custom', message: MALFORMED });
      return z.NEVER;
    }
    return d;
  });
}

export function optInstant() {
  return z.unknown().optional().transform((v, ctx): Date | null => {
    if (v === undefined || v === null) return null;
    const d = parseInstant(v);
    if (d === MALFORMED) {
      ctx.addIssue({ code: 'custom', message: MALFORMED });
      return z.NEVER;
    }
    return d;
  });
}

function listBase<T extends ZodType>(item: T, rules: { min?: number; max?: number; notEmpty?: boolean; notNull?: boolean }) {
  return z.array(item, { error: typeError(rules.notEmpty ? MSG.notEmpty : rules.notNull ? MSG.notNull : undefined) }).superRefine((a, ctx) => {
    if (rules.notEmpty && a.length === 0) ctx.addIssue({ code: 'custom', message: MSG.notEmpty });
    if ((rules.min !== undefined || rules.max !== undefined) && (a.length < (rules.min ?? 0) || a.length > (rules.max ?? INT_MAX))) {
      ctx.addIssue({ code: 'custom', message: MSG.size(rules.min ?? 0, rules.max ?? INT_MAX) });
    }
  });
}

/** Optional list with `@Size`. */
export function list<T extends ZodType>(item: T, rules: { min?: number; max?: number } = {}) {
  return listBase(item, rules).nullish();
}

/** Required list: `@NotEmpty` or `@NotNull` (+ optional `@Size`). */
export function reqList<T extends ZodType>(item: T, rules: { min?: number; max?: number; notEmpty?: boolean } = {}) {
  return listBase(item, { ...rules, notNull: true });
}

/** Free-form JSON object of string values (e.g. request headers); null allowed. */
export function optStringMap() {
  return z.record(z.string(), z.string({ error: typeError() }), { error: typeError() }).nullish();
}

export function object<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape, { error: typeError() });
}

/** Spring-style property path: `components[0].displayName`. */
function fieldPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') out += `[${p}]`;
    else out += out === '' ? String(p) : `.${String(p)}`;
  }
  return out;
}

/** Validates a JSON request body against a schema built from the helpers above. */
export function parseBody<T extends ZodType>(schema: T, body: unknown): z.output<T> {
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw ApiException.badRequest('Malformed request');
  }
  const result = schema.safeParse(body, { reportInput: true });
  if (result.success) return result.data;
  const violations: FieldViolation[] = [];
  for (const issue of result.error.issues) {
    if (issue.message === MALFORMED) throw ApiException.badRequest('Malformed request');
    if (issue.code === 'invalid_type' || issue.code === 'invalid_value' || issue.code === 'invalid_union') {
      const input = (issue as { input?: unknown }).input;
      if (input !== undefined && input !== null) throw ApiException.badRequest('Malformed request');
    }
    violations.push({ field: fieldPath(issue.path), message: issue.message });
  }
  throw ApiException.validation(violations);
}

/** Optional request body (`@RequestBody(required = false)`): absent body yields undefined. */
export function parseOptionalBody<T extends ZodType>(schema: T, body: unknown): z.output<T> | undefined {
  if (body === undefined || body === null || (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0)) {
    return undefined;
  }
  return parseBody(schema, body);
}

// ---------------------------------------------------------------- query string and path parameters

function first(v: unknown): string | undefined {
  if (Array.isArray(v)) return first(v[0]);
  return typeof v === 'string' ? v : undefined;
}

export function queryString(req: Request, name: string): string | undefined {
  const v = first((req.query as Record<string, unknown>)[name]);
  return v === undefined || v === '' ? undefined : v;
}

export function queryUuid(req: Request, name: string): string | undefined {
  const v = queryString(req, name);
  if (v === undefined) return undefined;
  if (!UUID_RE.test(v.trim())) throw ApiException.badRequest('Malformed request');
  return v.trim().toLowerCase();
}

export function queryInt(req: Request, name: string, defaultValue: number): number {
  const v = queryString(req, name);
  if (v === undefined) return defaultValue;
  if (!/^-?\d+$/.test(v.trim())) throw ApiException.badRequest('Malformed request');
  return Number(v.trim());
}

export function queryInstant(req: Request, name: string): Date | undefined {
  const v = queryString(req, name);
  if (v === undefined) return undefined;
  const d = parseInstant(v.trim());
  if (d === MALFORMED) throw ApiException.badRequest('Malformed request');
  return d;
}

export function queryEnum<T extends string>(req: Request, name: string, values: readonly T[]): T | undefined {
  const v = queryString(req, name);
  if (v === undefined) return undefined;
  if (!(values as readonly string[]).includes(v)) throw ApiException.badRequest('Malformed request');
  return v as T;
}

export function pathUuid(req: Request, name: string): string {
  const v = (req.params as Record<string, string | undefined>)[name];
  if (!v || !UUID_RE.test(v)) throw ApiException.badRequest('Malformed request');
  return v.toLowerCase();
}

/** `@Min/@Max` on a query parameter (ConstraintViolationException in Spring). */
export function checkRange(field: string, value: number, min: number, max: number): number {
  const errors: FieldViolation[] = [];
  if (value < min) errors.push({ field, message: MSG.min(min) });
  if (value > max) errors.push({ field, message: MSG.max(max) });
  if (errors.length) throw ApiException.validation(errors);
  return value;
}
