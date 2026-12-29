import { getLogger } from '../config/logger.js';
import type { Metrics } from '../ops/metrics.js';

const log = getLogger('circuit-breaker');

export const BREAKER_STATES = ['CLOSED', 'OPEN', 'HALF_OPEN'] as const;
export type BreakerState = (typeof BREAKER_STATES)[number];

export interface BreakerTransition {
  at: string;
  from: BreakerState;
  to: BreakerState;
  reason: string;
}

export interface BreakerSettings {
  failureThreshold: number;
  openDurationMs: number;
  halfOpenMaxCalls: number;
}

/**
 * Circuit breaker protecting the platform's OWN outbound integrations (notification channels, recovery webhooks).
 * It is never used to gate checks of monitored target APIs: a monitored API that fails must still be checked so the
 * failure is observed.
 *
 *   CLOSED --(failureThreshold consecutive failures)--> OPEN --(openDuration elapsed)--> HALF_OPEN
 *   HALF_OPEN --(trial call succeeds)--> CLOSED ; HALF_OPEN --(trial call fails)--> OPEN
 *
 * Node runs callers on one event loop, so plain fields replace Java's synchronized methods.
 */
export class CircuitBreaker {
  private state: BreakerState = 'CLOSED';
  private consecutiveFailures = 0;
  private halfOpenInFlight = 0;
  private openedAt = 0;
  private readonly transitions: BreakerTransition[] = [];

  constructor(
    readonly name: string,
    private readonly settings: BreakerSettings,
    private readonly listener?: (t: BreakerTransition) => void,
    private readonly clock: () => number = Date.now,
  ) {}

  /** @returns true if a call may proceed now. Callers must report the outcome via onSuccess/onFailure. */
  tryAcquire(): boolean {
    if (this.state === 'OPEN') {
      if (this.clock() - this.openedAt >= this.settings.openDurationMs) this.transition('HALF_OPEN', 'open duration elapsed');
      else return false;
    }
    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenInFlight >= this.settings.halfOpenMaxCalls) return false;
      this.halfOpenInFlight++;
    }
    return true;
  }

  onSuccess(): void {
    this.consecutiveFailures = 0;
    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = 0;
      this.transition('CLOSED', 'trial call succeeded');
    }
  }

  onFailure(reason: string): void {
    this.consecutiveFailures++;
    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = 0;
      this.openedAt = this.clock();
      this.transition('OPEN', `trial call failed: ${reason}`);
    } else if (this.state === 'CLOSED' && this.consecutiveFailures >= this.settings.failureThreshold) {
      this.openedAt = this.clock();
      this.transition('OPEN', `${this.consecutiveFailures} consecutive failures: ${reason}`);
    }
  }

  /** When the breaker allows a trial call again (null unless open). */
  retryAt(): Date | null {
    return this.state === 'OPEN' ? new Date(this.openedAt + this.settings.openDurationMs) : null;
  }

  currentState(): BreakerState {
    return this.state;
  }

  history(): BreakerTransition[] {
    return [...this.transitions];
  }

  private transition(to: BreakerState, reason: string) {
    const t: BreakerTransition = { at: new Date(this.clock()).toISOString(), from: this.state, to, reason };
    this.state = to;
    this.transitions.unshift(t);
    if (this.transitions.length > 20) this.transitions.length = 20;
    this.listener?.(t);
  }
}

/** Per-process registry of circuit breakers, exposed at /actuator/circuitbreakers (ops credentials required). */
export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly settings: BreakerSettings,
    private readonly metrics?: Metrics,
    private readonly clock: () => number = Date.now,
  ) {}

  get(name: string): CircuitBreaker {
    let cb = this.breakers.get(name);
    if (!cb) {
      cb = new CircuitBreaker(
        name,
        this.settings,
        (t) => {
          log.warn({ breaker: name, from: t.from, to: t.to, reason: t.reason }, 'Circuit breaker state changed');
          this.metrics?.circuitBreakerTransitions.inc({ name, to: t.to });
          this.metrics?.circuitBreakerState.set({ name }, BREAKER_STATES.indexOf(t.to));
        },
        this.clock,
      );
      this.metrics?.circuitBreakerState.set({ name }, 0);
      this.breakers.set(name, cb);
    }
    return cb;
  }

  snapshot(): Record<string, { state: BreakerState; history: BreakerTransition[] }> {
    const out: Record<string, { state: BreakerState; history: BreakerTransition[] }> = {};
    for (const name of [...this.breakers.keys()].sort()) {
      const b = this.breakers.get(name)!;
      out[name] = { state: b.currentState(), history: b.history() };
    }
    return out;
  }
}
