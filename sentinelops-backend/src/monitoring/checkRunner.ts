import pRetry from 'p-retry';
import type { Metrics } from '../ops/metrics.js';
import type { MonitorSecrets } from '../monitor/monitorSecrets.js';
import { evaluate, failureOutcome, isFailure, type CheckOutcome, type Expectations } from './checkEvaluator.js';
import { classify } from './failure.js';
import type { ProbeRequest, SafeHttpClient } from './safeHttpClient.js';

/** Monitor fields a check needs (a persisted monitor row or an unsaved draft from the form). */
export interface CheckTarget extends Expectations {
  url: string;
  httpMethod: 'GET' | 'HEAD' | 'POST' | string;
  requestBody: string | null;
  requestHeadersEnc: string | null;
  authConfigEnc: string | null;
  authType: string;
  timeoutMs: number;
  followRedirects: boolean;
  retryCount: number;
  retryDelayMs: number;
}

export interface ExecutedCheck {
  outcome: CheckOutcome;
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  retries: number;
}

/** Upper bound of a single backoff delay between monitoring retries. */
export const MAX_RETRY_DELAY_MS = 30_000;

class RetryableOutcome extends Error {
  constructor(readonly outcome: CheckOutcome) {
    super(outcome.message ?? 'check failed');
  }
}

/**
 * Executes one logical health check: one attempt plus the monitor's transport retries (GET/HEAD only; POST checks are
 * never retried automatically). Monitoring retries absorb transient blips; they are separate from detection thresholds
 * and from recovery actions.
 *
 * Retry delays use exponential backoff with jitter via p-retry: the n-th retry waits
 * `retryDelayMs × 2^(n-1) × random[1, 2)`, capped at {@link MAX_RETRY_DELAY_MS}. (The Java edition waited a fixed
 * `retryDelayMs`; the first delay is the same lower bound.) SSRF-blocked targets are never retried.
 */
export class CheckRunner {
  constructor(
    private readonly http: SafeHttpClient,
    private readonly secrets: MonitorSecrets,
    private readonly metrics?: Metrics,
  ) {}

  async run(m: CheckTarget, signal?: AbortSignal): Promise<ExecutedCheck> {
    const startedAt = new Date();
    const t0 = performance.now();
    const retryable = m.httpMethod !== 'POST';
    const maxRetries = retryable ? Math.max(0, m.retryCount) : 0;
    let attempts = 0;
    let outcome: CheckOutcome;
    try {
      outcome = await pRetry(
        async () => {
          attempts++;
          const o = await this.attempt(m);
          if (isFailure(o) && o.failureType !== 'BLOCKED_TARGET' && attempts <= maxRetries) throw new RetryableOutcome(o);
          return o;
        },
        {
          retries: maxRetries,
          factor: 2,
          minTimeout: Math.max(0, m.retryDelayMs),
          maxTimeout: Math.max(m.retryDelayMs, MAX_RETRY_DELAY_MS),
          randomize: true,
          signal,
          shouldRetry: ({ error }) => error instanceof RetryableOutcome,
        },
      );
    } catch (e) {
      if (e instanceof RetryableOutcome) outcome = e.outcome;
      else throw e;
    }
    const durationMs = Math.round(performance.now() - t0);
    this.metrics?.checksExecuted.inc({ result: outcome.result });
    this.metrics?.checkDuration.observe({ result: outcome.result }, durationMs / 1000);
    return { outcome, startedAt, completedAt: new Date(), durationMs, retries: attempts - 1 };
  }

  async attempt(m: CheckTarget): Promise<CheckOutcome> {
    const req: ProbeRequest = {
      url: m.url,
      method: m.httpMethod as ProbeRequest['method'],
      headers: this.secrets.effectiveHeaders(m),
      body: m.httpMethod === 'POST' ? m.requestBody : null,
      timeoutMs: m.timeoutMs,
      followRedirects: m.followRedirects,
    };
    try {
      return evaluate(m, await this.http.execute(req));
    } catch (e) {
      const c = classify(e);
      return failureOutcome(c.type, c.message);
    }
  }
}
