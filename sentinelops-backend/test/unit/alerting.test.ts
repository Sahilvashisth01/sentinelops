import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { describe as describeFailure, severityOf } from '../../src/incident/incidentLifecycle.js';
import { ChannelSenders, DeliveryError, hmac } from '../../src/notification/channelSenders.js';
import { RecordingMailSender } from '../../src/notification/mailer.js';
import { alertBody, alertSubject, deliveryBackoffMs } from '../../src/notification/notificationEngine.js';
import { CircuitBreaker, CircuitBreakerRegistry } from '../../src/resilience/circuitBreaker.js';
import { backoffSecondsForAttempt } from '../../src/recovery/recoveryService.js';
import { FAILURE_TYPES, type FailureType } from '../../src/monitoring/failure.js';
import type { ProbeRequest, ProbeResponse, SafeHttpClient } from '../../src/monitoring/safeHttpClient.js';
import { Metrics } from '../../src/ops/metrics.js';

const settings = { failureThreshold: 3, openDurationMs: 30_000, halfOpenMaxCalls: 1 };

describe('circuit breaker (own integrations)', () => {
  it('opens after the threshold of consecutive failures, half-opens after the open duration and closes on success', () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker('x', settings, undefined, () => now);
    expect(cb.tryAcquire()).toBe(true);
    cb.onFailure('a');
    cb.onFailure('b');
    expect(cb.currentState()).toBe('CLOSED');
    cb.onSuccess(); // a success resets the consecutive count
    cb.onFailure('a');
    cb.onFailure('b');
    expect(cb.currentState()).toBe('CLOSED');
    cb.onFailure('c');
    expect(cb.currentState()).toBe('OPEN');
    expect(cb.retryAt()!.getTime()).toBe(now + 30_000);
    expect(cb.tryAcquire()).toBe(false);
    now += 29_999;
    expect(cb.tryAcquire()).toBe(false);
    now += 1;
    expect(cb.tryAcquire()).toBe(true); // trial call
    expect(cb.currentState()).toBe('HALF_OPEN');
    expect(cb.tryAcquire()).toBe(false); // only halfOpenMaxCalls trial calls
    cb.onSuccess();
    expect(cb.currentState()).toBe('CLOSED');
    expect(cb.retryAt()).toBeNull();
    expect(cb.history().map((t) => `${t.from}->${t.to}`)).toEqual(['HALF_OPEN->CLOSED', 'OPEN->HALF_OPEN', 'CLOSED->OPEN']);
    expect(cb.history()[2]!.reason).toBe('3 consecutive failures: c');
  });

  it('re-opens when the half-open trial call fails and keeps at most 20 transitions', () => {
    let now = 0;
    const cb = new CircuitBreaker('y', { ...settings, failureThreshold: 1 }, undefined, () => now);
    cb.onFailure('boom');
    for (let i = 0; i < 15; i++) {
      now += 30_000;
      expect(cb.tryAcquire()).toBe(true);
      cb.onFailure('still down');
      expect(cb.currentState()).toBe('OPEN');
    }
    expect(cb.history()).toHaveLength(20);
    expect(cb.history()[0]!.reason).toBe('trial call failed: still down');
  });

  it('registry shares breakers by name, exports metrics and snapshots state', async () => {
    const metrics = new Metrics('api');
    const reg = new CircuitBreakerRegistry({ ...settings, failureThreshold: 1 }, metrics);
    expect(reg.get('notify:WEBHOOK:1')).toBe(reg.get('notify:WEBHOOK:1'));
    reg.get('notify:WEBHOOK:1').onFailure('x');
    reg.get('b');
    expect(reg.snapshot()['notify:WEBHOOK:1']!.state).toBe('OPEN');
    expect(Object.keys(reg.snapshot())).toEqual(['b', 'notify:WEBHOOK:1']);
    const text = await metrics.registry.metrics();
    expect(text).toContain('sentinel_circuitbreaker_state{name="notify:WEBHOOK:1"');
    expect(text).toMatch(/sentinel_circuitbreaker_transitions_total\{name="notify:WEBHOOK:1",to="OPEN"[^}]*\} 1/);
  });
});

describe('alert retry backoff', () => {
  it('uses full jitter within [2 s, min(10 min, 5 s * 2^attempt)]', () => {
    expect(deliveryBackoffMs(1, () => 0)).toBe(2000);
    expect(deliveryBackoffMs(1, () => 0.999999)).toBe(10_000);
    expect(deliveryBackoffMs(3, () => 0.999999)).toBe(40_000);
    expect(deliveryBackoffMs(20, () => 0.999999)).toBe(600_000);
    for (let i = 0; i < 200; i++) {
      const v = deliveryBackoffMs(4);
      expect(v).toBeGreaterThanOrEqual(2000);
      expect(v).toBeLessThanOrEqual(80_000);
    }
  });

  it('recovery backoff is base * multiplier^(n-1), capped', () => {
    const p = { backoffBaseSeconds: 10, backoffMultiplier: 2 as unknown as never, maxBackoffSeconds: 60 };
    expect([1, 2, 3, 4, 5].map((n) => backoffSecondsForAttempt(p, n))).toEqual([10, 20, 40, 60, 60]);
  });
});

describe('severity policy and descriptions (Java SeverityPolicy)', () => {
  it('maps every failure type', () => {
    const expected: Record<FailureType, string> = {
      HTTP_5XX: 'MAJOR',
      UNEXPECTED_STATUS: 'MAJOR',
      CONNECTION_REFUSED: 'CRITICAL',
      CONNECTION_TIMEOUT: 'CRITICAL',
      CONNECTION_RESET: 'CRITICAL',
      DNS_FAILURE: 'CRITICAL',
      TLS_ERROR: 'CRITICAL',
      TIMEOUT: 'CRITICAL',
      RESPONSE_VALIDATION: 'WARNING',
      UNEXPECTED_BODY: 'WARNING',
      MALFORMED_RESPONSE: 'MAJOR',
      HIGH_LATENCY: 'WARNING',
      RESPONSE_TOO_LARGE: 'WARNING',
      BLOCKED_TARGET: 'INFO',
      UNKNOWN: 'WARNING',
    };
    for (const t of Object.keys(FAILURE_TYPES) as FailureType[]) expect([t, severityOf('DOWN', t)]).toEqual([t, expected[t]]);
    expect(severityOf('DOWN', null)).toBe('MAJOR');
    expect(severityOf('DEGRADED', 'TIMEOUT')).toBe('WARNING');
  });

  it('describes failures like Java', () => {
    expect(describeFailure('HTTP_5XX', 'HTTP 503')).toBe('Server error: HTTP 503');
    expect(describeFailure('TIMEOUT', '  ')).toBe('Request timeout');
    expect(describeFailure(null, 'x')).toBe('x');
    expect(describeFailure(null, null)).toBe('');
  });

  it('builds alert subjects and bodies', () => {
    const inc = { id: 'i', organizationId: 'o', number: 7n, title: 'Billing is down', status: 'OPEN', severity: 'CRITICAL', failureType: 'TIMEOUT', description: 'Request timeout' };
    const m = { name: 'Billing' };
    expect(alertSubject('INCIDENT_OPENED', inc, m)).toBe('[CRITICAL] Billing is down');
    expect(alertSubject('INCIDENT_RESOLVED', inc, m)).toBe('[RESOLVED] Billing recovered');
    expect(alertSubject('INCIDENT_RESOLVED', { ...inc, title: 'Billing is degraded' }, m)).toBe('[RESOLVED] Billing recovered');
    expect(alertSubject('INCIDENT_ESCALATED', inc, m)).toBe('[ESCALATED] Billing is down');
    expect(alertSubject('RECOVERY_STARTED', inc, m)).toBe('[RECOVERY] Automated recovery started for Billing');
    expect(alertSubject('RECOVERY_SUCCEEDED', inc, m)).toBe('[RECOVERY] Billing recovered after automated recovery');
    expect(alertBody(inc, m, 'Downtime: 5m 0s')).toBe('Monitor: Billing\nIncident #7 - OPEN\nSeverity: CRITICAL\nFailure: TIMEOUT\nRequest timeout\nDowntime: 5m 0s');
    expect(alertBody({ ...inc, failureType: null, description: null }, m, null)).toBe('Monitor: Billing\nIncident #7 - OPEN\nSeverity: CRITICAL');
  });
});

class FakeHttp {
  requests: ProbeRequest[] = [];
  status = 200;
  error: Error | null = null;
  async execute(r: ProbeRequest): Promise<ProbeResponse> {
    this.requests.push(r);
    if (this.error) throw this.error;
    return { status: this.status, elapsedMs: 1, sizeBytes: 0, body: '', contentType: null, finalUrl: r.url, redirects: 0, redirectLocation: null };
  }
}

describe('channel senders', () => {
  const msg = { eventType: 'INCIDENT_OPENED', subject: '[MAJOR] Api is down', body: 'Monitor: Api', severity: 'MAJOR', data: { incidentId: 'i1', monitorId: 'm1' } };
  const make = () => {
    const http = new FakeHttp();
    const mail = new RecordingMailSender();
    return { http, mail, senders: new ChannelSenders(mail, http as unknown as SafeHttpClient, 'alerts@sentinelops.local', 'http://app.test') };
  };

  it('formats Slack messages with event emoji, without following redirects', async () => {
    const { http, senders } = make();
    await senders.send('SLACK', { webhookUrl: 'https://hooks.slack.com/services/x' }, msg);
    await senders.send('SLACK', { webhookUrl: 'https://hooks.slack.com/services/x' }, { ...msg, eventType: 'INCIDENT_RESOLVED' });
    await senders.send('SLACK', { webhookUrl: 'https://hooks.slack.com/services/x' }, { ...msg, eventType: 'INCIDENT_ESCALATED' });
    await senders.send('SLACK', { webhookUrl: 'https://hooks.slack.com/services/x' }, { ...msg, eventType: 'TEST' });
    expect(http.requests.map((r) => JSON.parse(r.body!).text.split(' ')[0])).toEqual([':red_circle:', ':white_check_mark:', ':rotating_light:', ':wave:']);
    expect(JSON.parse(http.requests[0]!.body!)).toEqual({ text: ':red_circle: *[MAJOR] Api is down*\nMonitor: Api' });
    expect(http.requests[0]).toMatchObject({ method: 'POST', followRedirects: false, timeoutMs: 8000 });
  });

  it('signs generic webhooks with HMAC-SHA256 of the exact body', async () => {
    const { http, senders } = make();
    await senders.send('WEBHOOK', { webhookUrl: 'https://hooks.example.com/x', secret: 's3cret' }, msg);
    const r = http.requests[0]!;
    const body = JSON.parse(r.body!);
    expect(body).toMatchObject({ event: 'INCIDENT_OPENED', subject: msg.subject, message: msg.body, severity: 'MAJOR', data: { incidentId: 'i1', monitorId: 'm1' } });
    expect(Object.keys(body)).toEqual(['event', 'subject', 'message', 'severity', 'timestamp', 'data']);
    expect(r.headers['X-SentinelOps-Event']).toBe('INCIDENT_OPENED');
    expect(r.headers['X-SentinelOps-Signature']).toBe(`sha256=${createHmac('sha256', 's3cret').update(r.body!).digest('hex')}`);
    expect(hmac('k', 'b')).toBe(createHmac('sha256', 'k').update('b').digest('hex'));
    await senders.send('WEBHOOK', { webhookUrl: 'https://hooks.example.com/x' }, msg);
    expect(http.requests[1]!.headers['X-SentinelOps-Signature']).toBeUndefined();
  });

  it('turns non-2xx responses and transport errors into sanitized delivery errors', async () => {
    const { http, senders } = make();
    http.status = 500;
    await expect(senders.send('WEBHOOK', { webhookUrl: 'https://h.example.com/x' }, msg)).rejects.toThrow(new DeliveryError('Endpoint responded with HTTP 500'));
    http.error = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' });
    await expect(senders.send('WEBHOOK', { webhookUrl: 'https://h.example.com/x' }, msg)).rejects.toThrow('Connection refused');
    await expect(senders.send('WEBHOOK', {}, msg)).rejects.toThrow('No URL configured');
  });

  it('sends e-mail through SMTP with the configured sender and reports SMTP failures by error code', async () => {
    const { mail, senders } = make();
    await senders.send('EMAIL', { recipients: ['a@x.io', 'b@x.io'] }, msg);
    expect(mail.sent[0]).toEqual({ from: 'alerts@sentinelops.local', to: ['a@x.io', 'b@x.io'], subject: '[SentinelOps] [MAJOR] Api is down', text: 'Monitor: Api\n\nhttp://app.test' });
    mail.failWith = Object.assign(new Error('Invalid login: 535 password=hunter2'), { code: 'EAUTH' });
    await expect(senders.send('EMAIL', { recipients: ['a@x.io'] }, msg)).rejects.toThrow(new DeliveryError('SMTP delivery failed: EAUTH'));
    await expect(senders.send('EMAIL', { recipients: [] }, msg)).rejects.toThrow('No recipients configured');
  });
});
