import { z } from 'zod';
import type { Monitor, MonitorRequest } from '@/types';

export const monitorSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(120),
    description: z.string().max(1000).optional(),
    url: z.string().trim().url('Enter a full http(s) URL').refine((u) => /^https?:\/\//i.test(u), 'Only http and https are allowed'),
    httpMethod: z.enum(['GET', 'HEAD', 'POST']),
    postIsSafe: z.boolean(),
    expectedStatusCodes: z.string().trim().regex(/^(\s*([1-5]xx|\d{3}(-\d{3})?)\s*)(,\s*([1-5]xx|\d{3}(-\d{3})?)\s*)*$/, 'e.g. 200-299,301'),
    headers: z.array(z.object({ name: z.string().trim().min(1, 'Header name required').regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, 'Invalid header name'), value: z.string().optional() })),
    requestBody: z.string().max(10000).optional(),
    authType: z.enum(['NONE', 'BEARER', 'BASIC', 'API_KEY', 'CUSTOM_HEADERS']),
    authToken: z.string().optional(),
    authUsername: z.string().optional(),
    authPassword: z.string().optional(),
    authHeaderName: z.string().optional(),
    authApiKey: z.string().optional(),
    checkIntervalSeconds: z.coerce.number().int().min(10, 'Minimum 10 seconds').max(86400),
    timeoutMs: z.coerce.number().int().min(500).max(30000),
    expectedBodyContains: z.string().max(500).optional(),
    expectedJsonPath: z.string().max(255).optional().refine((v) => !v || v.startsWith('$'), 'JSON path must start with $'),
    expectedJsonValue: z.string().max(255).optional(),
    maxResponseTimeMs: z.coerce.number().int().min(50).max(60000),
    retryCount: z.coerce.number().int().min(0).max(3),
    retryDelayMs: z.coerce.number().int().min(0).max(10000),
    followRedirects: z.boolean(),
    region: z.string().regex(/^[a-z0-9-]*$/, 'lowercase letters, digits, dashes'),
    failureThreshold: z.coerce.number().int().min(1).max(20),
    recoveryThreshold: z.coerce.number().int().min(1).max(20),
    degradedThreshold: z.coerce.number().int().min(1).max(20),
    recoveryPolicyId: z.string().optional(),
    active: z.boolean(),
  })
  .refine((v) => v.httpMethod !== 'POST' || v.postIsSafe, { path: ['postIsSafe'], message: 'Confirm that this POST endpoint is safe and idempotent' })
  .refine((v) => v.timeoutMs < v.checkIntervalSeconds * 1000, { path: ['timeoutMs'], message: 'Timeout must be shorter than the interval' });

export type MonitorForm = z.infer<typeof monitorSchema>;

export const monitorDefaults: MonitorForm = {
  name: '', description: '', url: 'https://', httpMethod: 'GET', postIsSafe: false, expectedStatusCodes: '200-299', headers: [],
  requestBody: '', authType: 'NONE', authToken: '', authUsername: '', authPassword: '', authHeaderName: '', authApiKey: '',
  checkIntervalSeconds: 60, timeoutMs: 10000, expectedBodyContains: '', expectedJsonPath: '', expectedJsonValue: '',
  maxResponseTimeMs: 2000, retryCount: 1, retryDelayMs: 1000, followRedirects: false, region: 'default',
  failureThreshold: 3, recoveryThreshold: 2, degradedThreshold: 3, recoveryPolicyId: '', active: true,
};

export function fromMonitor(m: Monitor): MonitorForm {
  return {
    ...monitorDefaults,
    name: m.name, description: m.description ?? '', url: m.url, httpMethod: m.httpMethod, postIsSafe: m.postIsSafe,
    expectedStatusCodes: m.expectedStatusCodes, headers: m.headers.map((h) => ({ name: h.name, value: '' })),
    requestBody: m.requestBody ?? '', authType: m.authType, checkIntervalSeconds: m.checkIntervalSeconds, timeoutMs: m.timeoutMs,
    expectedBodyContains: m.expectedBodyContains ?? '', expectedJsonPath: m.expectedJsonPath ?? '', expectedJsonValue: m.expectedJsonValue ?? '',
    maxResponseTimeMs: m.maxResponseTimeMs, retryCount: m.retryCount, retryDelayMs: m.retryDelayMs, followRedirects: m.followRedirects,
    region: m.region, failureThreshold: m.failureThreshold, recoveryThreshold: m.recoveryThreshold, degradedThreshold: m.degradedThreshold,
    recoveryPolicyId: m.recoveryPolicyId ?? '', active: m.active,
  };
}

/** Empty secret inputs are sent as null so the backend keeps the stored value (write-only secrets). */
export function toRequest(v: MonitorForm): MonitorRequest {
  const blank = (s?: string) => (s && s.length ? s : undefined);
  return {
    name: v.name, description: v.description || null, url: v.url, httpMethod: v.httpMethod, postIsSafe: v.postIsSafe,
    expectedStatusCodes: v.expectedStatusCodes,
    headers: v.headers.map((h) => ({ name: h.name, value: h.value ? h.value : null })),
    requestBody: v.httpMethod === 'POST' ? v.requestBody || null : null,
    authType: v.authType,
    auth: v.authType === 'NONE' || v.authType === 'CUSTOM_HEADERS' ? null : {
      token: blank(v.authToken), username: blank(v.authUsername), password: blank(v.authPassword),
      headerName: blank(v.authHeaderName), apiKey: blank(v.authApiKey),
    },
    checkIntervalSeconds: v.checkIntervalSeconds, timeoutMs: v.timeoutMs,
    expectedBodyContains: v.expectedBodyContains || null, expectedJsonPath: v.expectedJsonPath || null,
    expectedJsonValue: v.expectedJsonValue || null, maxResponseTimeMs: v.maxResponseTimeMs,
    retryCount: v.httpMethod === 'POST' ? 0 : v.retryCount, retryDelayMs: v.retryDelayMs, followRedirects: v.followRedirects,
    region: v.region || 'default', failureThreshold: v.failureThreshold, recoveryThreshold: v.recoveryThreshold,
    degradedThreshold: v.degradedThreshold, recoveryPolicyId: v.recoveryPolicyId || null, active: v.active,
  };
}
