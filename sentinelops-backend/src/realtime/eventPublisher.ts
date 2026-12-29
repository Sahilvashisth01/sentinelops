import type { Redis } from 'ioredis';
import { getLogger } from '../config/logger.js';

const log = getLogger('events');

/** Pub/Sub channel every API node listens on (same name as the Java edition). */
export const EVENTS_CHANNEL = 'sentinel:events';
/** Capped Redis stream holding recent events for missed-update replay after a reconnect. */
export const EVENTS_STREAM = 'sentinel:events:log';

export const EVENT_TYPES = [
  'MONITOR_STATUS_CHANGED',
  'INCIDENT_CREATED',
  'INCIDENT_UPDATED',
  'INCIDENT_RESOLVED',
  'RECOVERY_STARTED',
  'RECOVERY_UPDATED',
  'RECOVERY_COMPLETED',
  'ALERT_DELIVERED',
  'ALERT_FAILED',
  'METRICS_UPDATED',
  'NOTIFICATION_CREATED',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Wire format (Java RealtimeEvent + `id`). `id` is the Redis stream id ("<ms>-<seq>"): unique, monotonically
 * increasing in publish order, used by clients to de-duplicate and to ask for a replay after reconnecting.
 */
export interface RealtimeEvent {
  id?: string;
  type: EventType;
  organizationId: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

/**
 * Appends the event to the capped stream and publishes it in ONE atomic server-side step, so every published event is
 * replayable and every replayable event was published (no gap between the two). The published JSON carries the id.
 */
const PUBLISH_SCRIPT = `
local id = redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[2], '*', 'org', ARGV[3], 'e', ARGV[1])
redis.call('PUBLISH', KEYS[2], '{"id":"' .. id .. '",' .. string.sub(ARGV[1], 2))
return id`;

/**
 * Publishes organization-scoped realtime events through Redis so events from any process (API or worker) reach every
 * API node, which forwards them to its STOMP subscribers. Callers publish only after their transaction committed
 * (pending-event lists flushed after `$transaction` resolves), so a rolled-back change never produces an event.
 * Events are change notifications: PostgreSQL stays the source of truth, clients re-read state over REST. A Redis
 * outage loses only notifications (logged); API nodes tell their clients to resynchronize when Redis returns.
 */
export class EventPublisher {
  constructor(
    private readonly redis: Redis,
    private readonly replayLimit = 10_000,
  ) {}

  publish(type: EventType, organizationId: string, payload: Record<string, unknown>): void {
    void this.publishAsync(type, organizationId, payload);
  }

  /** @returns the event id, or null if Redis was unavailable. */
  async publishAsync(type: EventType, organizationId: string, payload: Record<string, unknown>): Promise<string | null> {
    const event: RealtimeEvent = { type, organizationId, payload, occurredAt: new Date().toISOString() };
    try {
      return (await this.redis.eval(PUBLISH_SCRIPT, 2, EVENTS_STREAM, EVENTS_CHANNEL, JSON.stringify(event), this.replayLimit, organizationId)) as string;
    } catch (e) {
      log.warn({ type, err: (e as Error).message }, 'Realtime event not published (Redis unavailable)');
      return null;
    }
  }
}
