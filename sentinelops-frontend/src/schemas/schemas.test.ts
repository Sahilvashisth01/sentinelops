import { describe, expect, it } from 'vitest';
import { monitorDefaults, monitorSchema, toRequest } from '@/schemas/monitor';
import { policySchema } from '@/pages/RecoveryPage';

describe('monitor schema', () => {
  const valid = { ...monitorDefaults, name: 'API', url: 'https://example.com/health' };

  it('accepts a valid monitor and rejects bad URLs and schemes', () => {
    expect(monitorSchema.safeParse(valid).success).toBe(true);
    expect(monitorSchema.safeParse({ ...valid, url: 'ftp://example.com' }).success).toBe(false);
    expect(monitorSchema.safeParse({ ...valid, url: 'not a url' }).success).toBe(false);
  });

  it('enforces interval and timeout relationships', () => {
    expect(monitorSchema.safeParse({ ...valid, checkIntervalSeconds: 5 }).success).toBe(false);
    expect(monitorSchema.safeParse({ ...valid, checkIntervalSeconds: 10, timeoutMs: 10000 }).success).toBe(false);
  });

  it('requires POST checks to be explicitly declared safe', () => {
    expect(monitorSchema.safeParse({ ...valid, httpMethod: 'POST', postIsSafe: false }).success).toBe(false);
    expect(monitorSchema.safeParse({ ...valid, httpMethod: 'POST', postIsSafe: true }).success).toBe(true);
  });

  it('maps form values to the API request', () => {
    const req = toRequest(monitorSchema.parse(valid));
    expect(req.name).toBe('API');
    expect(req.recoveryPolicyId).toBeNull();
  });
});

describe('recovery policy schema', () => {
  const base = {
    name: 'Restart', description: '', enabled: true, minSeverity: 'WARNING', actions: ['WEBHOOK'], initialDelaySeconds: 0,
    maxAttempts: 3, backoffBaseSeconds: 10, backoffMultiplier: 2, maxBackoffSeconds: 300, cooldownSeconds: 600,
    actionTimeoutSeconds: 10, verificationChecks: 2, verificationDelaySeconds: 5, requiresApproval: false, webhookUrl: '',
    webhookSecret: '', webhookIdempotent: false, escalateOnFailure: true,
  };
  it('requires an http(s) webhook URL for the webhook action and at least one action', () => {
    expect(policySchema.safeParse(base).success).toBe(false);
    expect(policySchema.safeParse({ ...base, webhookUrl: 'https://ops.example.com/restart' }).success).toBe(true);
    expect(policySchema.safeParse({ ...base, actions: [] }).success).toBe(false);
    expect(policySchema.safeParse({ ...base, actions: ['NOTIFY_TEAM'], maxAttempts: 50 }).success).toBe(false);
  });
});
