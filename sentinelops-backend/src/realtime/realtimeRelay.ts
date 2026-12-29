import type { Redis } from 'ioredis';
import { getLogger } from '../config/logger.js';
import type { Metrics } from '../ops/metrics.js';
import { EVENT_TYPES, EVENTS_CHANNEL, EVENTS_STREAM, type RealtimeEvent } from './eventPublisher.js';
import { compareEventIds, EVENT_ID_RE } from './topics.js';

const log = getLogger('realtime-relay');

/** Where relayed events go (the STOMP broker of this API node). */
export interface RealtimeSink {
  deliver(event: RealtimeEvent): void;
  /** Tell every client to re-read state over REST (events may have been lost). */
  resyncAll(reason: string): void;
}

export type ReplayResult = { events: RealtimeEvent[] } | { resync: 'gap' | 'reset' | 'too-many' | 'unavailable' };

const DEDUP_SIZE = 10_000;
const REPLAY_MAX = 500;
const KNOWN = new Set<string>(EVENT_TYPES);

function decode(raw: string): RealtimeEvent | null {
  try {
    const e = JSON.parse(raw) as RealtimeEvent;
    if (typeof e !== 'object' || e === null || typeof e.organizationId !== 'string' || !KNOWN.has(e.type)) return null;
    if (e.id !== undefined && (typeof e.id !== 'string' || !EVENT_ID_RE.test(e.id))) return null;
    return e;
  } catch {
    return null;
  }
}

/** Stream entry -> event ("e" holds the JSON without id). */
function fromEntry(id: string, fields: string[]): RealtimeEvent | null {
  const i = fields.indexOf('e');
  if (i < 0 || i % 2 !== 0) return null;
  const e = decode(fields[i + 1]!);
  return e ? { id, ...e } : null;
}

/**
 * Cross-process event coordination for one API node (Java RealtimeRelay + missed-event recovery).
 *
 * - Live path: a dedicated subscriber connection receives every event published on `sentinel:events` (by any API or
 *   worker process) and hands it to the local STOMP broker, which forwards it only to subscribers of that event's
 *   organization. Each node delivers to its own clients only, so N nodes never deliver one event twice to a client.
 * - De-duplication: event ids (Redis stream ids) seen recently are remembered; a re-published or replayed duplicate is
 *   dropped.
 * - Subscription restoration: ioredis re-subscribes automatically after a reconnect. The node then replays what it
 *   missed from the capped stream and tells its clients to resynchronize over REST, because events published while
 *   Redis itself was down were never recorded anywhere (PostgreSQL has the state; Redis only the notifications).
 * - Client replay: {@link replay} serves "everything for org X after id Y" to reconnecting clients, or says that a
 *   full resync is needed (gap, Redis restarted, too many, Redis unavailable).
 */
export class RealtimeRelay {
  private readonly seen = new Map<string, true>();
  private lastId: string | null = null;
  private disconnected = false;
  private started = false;

  constructor(
    private readonly subscriber: Redis,
    private readonly redis: Redis,
    private readonly sink: RealtimeSink,
    private readonly metrics?: Metrics,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.subscriber.on('message', (_channel: string, raw: string) => this.onMessage(raw));
    this.subscriber.on('close', () => {
      if (!this.disconnected) log.warn('Realtime subscription lost; clients will be resynchronized when Redis returns');
      this.disconnected = true;
    });
    this.subscriber.on('ready', () => {
      if (this.disconnected) {
        this.disconnected = false;
        void this.onRestored();
      }
    });
    try {
      await this.subscriber.subscribe(EVENTS_CHANNEL);
    } catch (e) {
      // Redis down at startup: ioredis subscribes once it connects (autoResubscribe keeps the intent).
      log.warn({ err: (e as Error).message }, 'Realtime subscription deferred until Redis is reachable');
      this.disconnected = true;
    }
  }

  get connected(): boolean {
    return !this.disconnected && this.subscriber.status === 'ready';
  }

  private onMessage(raw: string) {
    const e = decode(raw);
    if (!e) {
      this.metrics?.realtimeMessages.inc({ outcome: 'malformed' });
      log.warn('Dropping malformed realtime event');
      return;
    }
    this.dispatch(e);
  }

  /** De-duplicates by id and hands the event to the broker. */
  private dispatch(e: RealtimeEvent) {
    if (e.id !== undefined) {
      if (this.seen.has(e.id)) {
        this.metrics?.realtimeMessages.inc({ outcome: 'duplicate' });
        return;
      }
      this.seen.set(e.id, true);
      if (this.seen.size > DEDUP_SIZE) this.seen.delete(this.seen.keys().next().value!);
      if (this.lastId === null || compareEventIds(e.id, this.lastId) > 0) this.lastId = e.id;
    }
    this.metrics?.realtimeMessages.inc({ outcome: 'relayed' });
    this.sink.deliver(e);
  }

  private async onRestored() {
    log.info({ after: this.lastId }, 'Realtime subscription restored');
    try {
      if (this.lastId !== null) {
        const entries = (await this.redis.xrange(EVENTS_STREAM, `(${this.lastId}`, '+', 'COUNT', REPLAY_MAX)) as [string, string[]][];
        for (const [id, fields] of entries) {
          const e = fromEntry(id, fields);
          if (e) this.dispatch(e);
        }
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Could not replay missed events after reconnect');
    }
    this.sink.resyncAll('redis-reconnected');
  }

  /** Events of one organization published after `afterId` (exclusive), for a reconnecting client. */
  async replay(orgId: string, afterId: string, filter: ReadonlySet<string> | null): Promise<ReplayResult> {
    try {
      const info = (await this.redis.call('XINFO', 'STREAM', EVENTS_STREAM)) as unknown[];
      const field = (name: string) => info[info.indexOf(name) + 1];
      const lastGenerated = String(field('last-generated-id'));
      const first = field('first-entry') as [string, string[]] | null;
      if (compareEventIds(afterId, lastGenerated) > 0) return { resync: 'reset' }; // stream newer than the client's id: Redis was reset
      if (first && compareEventIds(afterId, first[0]) < 0) return { resync: 'gap' }; // older events were trimmed
      const events: RealtimeEvent[] = [];
      let cursor = `(${afterId}`;
      for (;;) {
        const batch = (await this.redis.xrange(EVENTS_STREAM, cursor, '+', 'COUNT', 1000)) as [string, string[]][];
        for (const [id, fields] of batch) {
          // cheap org filter on the raw field before decoding
          const orgIdx = fields.indexOf('org');
          if (orgIdx >= 0 && fields[orgIdx + 1] !== orgId) continue;
          const e = fromEntry(id, fields);
          if (!e || e.organizationId !== orgId || (filter && !filter.has(e.type))) continue;
          events.push(e);
          if (events.length > REPLAY_MAX) return { resync: 'too-many' };
        }
        if (batch.length < 1000) break;
        cursor = `(${batch[batch.length - 1]![0]}`;
      }
      return { events };
    } catch (e) {
      const msg = (e as Error).message;
      if (/no such key/i.test(msg)) return { resync: 'reset' }; // stream missing: Redis restarted without persistence
      log.warn({ err: msg }, 'Replay unavailable');
      return { resync: 'unavailable' };
    }
  }

  async stop(): Promise<void> {
    try {
      await this.subscriber.unsubscribe(EVENTS_CHANNEL);
    } catch {
      /* already disconnected */
    }
    this.subscriber.disconnect();
  }
}
