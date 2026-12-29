import type { RealtimeEvent } from '@/types';

/** Connection state shown in the header: live socket, reconnecting after a drop, or polling fallback. */
export type RealtimeStatus = 'connecting' | 'live' | 'reconnecting' | 'polling';

/** Query keys refreshed for each event. Events are change notifications; the data itself is re-read over REST. */
export const INVALIDATIONS: Record<Exclude<RealtimeEvent['type'], 'RESYNC'>, string[][]> = {
  MONITOR_STATUS_CHANGED: [['monitors'], ['monitor'], ['overview'], ['checks'], ['analytics'], ['audit']],
  METRICS_UPDATED: [['monitors'], ['monitor'], ['overview'], ['checks']],
  INCIDENT_CREATED: [['incidents'], ['incident'], ['overview'], ['monitors'], ['analytics'], ['audit']],
  INCIDENT_UPDATED: [['incidents'], ['incident'], ['audit']],
  INCIDENT_RESOLVED: [['incidents'], ['incident'], ['overview'], ['monitors'], ['analytics'], ['audit']],
  RECOVERY_STARTED: [['recovery'], ['incident'], ['audit']],
  RECOVERY_UPDATED: [['recovery'], ['incident'], ['audit']],
  RECOVERY_COMPLETED: [['recovery'], ['incident'], ['overview'], ['analytics'], ['audit']],
  ALERT_DELIVERED: [['deliveries'], ['audit']],
  ALERT_FAILED: [['deliveries'], ['audit']],
  NOTIFICATION_CREATED: [['inbox']],
};

/**
 * Coalesces query invalidations: a burst of events (e.g. METRICS_UPDATED after every check of many monitors)
 * refreshes each affected query once per window instead of once per event.
 */
export class InvalidationBatcher {
  private readonly pending = new Map<string, string[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private all = false;

  constructor(
    private readonly flushFn: (keys: string[][] | 'all') => void,
    private readonly windowMs = 300,
  ) {}

  add(keys: string[][] | 'all') {
    if (keys === 'all') this.all = true;
    else for (const k of keys) this.pending.set(JSON.stringify(k), k);
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.windowMs);
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.all) this.flushFn('all');
    else if (this.pending.size) this.flushFn([...this.pending.values()]);
    this.all = false;
    this.pending.clear();
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }
}

/** Compares Redis stream ids ("<ms>-<seq>") numerically. */
export function compareEventIds(a: string, b: string): number {
  const [am = '0', as = '0'] = a.split('-');
  const [bm = '0', bs = '0'] = b.split('-');
  const d = BigInt(am) - BigInt(bm);
  if (d !== 0n) return d < 0n ? -1 : 1;
  const e = BigInt(as) - BigInt(bs);
  return e === 0n ? 0 : e < 0n ? -1 : 1;
}

export type Accepted = 'event' | 'duplicate' | 'resync' | 'invalid';

/**
 * Per-organization event cursor: remembers the newest event id seen (sent as `x-last-event-id` when re-subscribing,
 * so the server replays what was missed) and drops duplicates (an event can arrive both live and in a replay).
 * Out-of-order arrival is harmless because every event only triggers a REST re-read.
 */
export class EventCursor {
  lastId: string | null = null;
  private readonly seen = new Set<string>();

  constructor(private readonly capacity = 2000) {}

  accept(raw: unknown): { kind: Accepted; event?: RealtimeEvent } {
    if (!raw || typeof raw !== 'object') return { kind: 'invalid' };
    const event = raw as RealtimeEvent;
    if (typeof event.type !== 'string' || typeof event.organizationId !== 'string') return { kind: 'invalid' };
    if (event.type === 'RESYNC') return { kind: 'resync', event };
    if (!(event.type in INVALIDATIONS)) return { kind: 'invalid' };
    if (typeof event.id === 'string' && /^\d+-\d+$/.test(event.id)) {
      if (this.seen.has(event.id)) return { kind: 'duplicate', event };
      this.seen.add(event.id);
      if (this.seen.size > this.capacity) this.seen.delete(this.seen.values().next().value as string);
      if (this.lastId === null || compareEventIds(event.id, this.lastId) > 0) this.lastId = event.id;
    }
    return { kind: 'event', event };
  }
}

/** True when the JWT is missing, unreadable, or expires within `marginMs` (refresh before (re)connecting). */
export function tokenExpiresWithin(token: string | null, marginMs: number, now = Date.now()): boolean {
  if (!token) return true;
  try {
    const part = token.split('.')[1];
    if (!part) return true;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp !== 'number' || exp * 1000 - now <= marginMs;
  } catch {
    return true;
  }
}
