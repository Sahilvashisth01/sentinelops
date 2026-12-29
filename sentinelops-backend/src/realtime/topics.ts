import type { EventType } from './eventPublisher.js';

/**
 * STOMP destinations. Every destination is scoped to one organization and requires membership of it.
 *
 *   /topic/org.<orgId>                  every event of the organization (the Java destination; used by the dashboard)
 *   /topic/org.<orgId>.monitors         MONITOR_STATUS_CHANGED, METRICS_UPDATED
 *   /topic/org.<orgId>.incidents        INCIDENT_CREATED, INCIDENT_UPDATED, INCIDENT_RESOLVED
 *   /topic/org.<orgId>.alerts           ALERT_DELIVERED, ALERT_FAILED, NOTIFICATION_CREATED
 *   /topic/org.<orgId>.recovery         RECOVERY_STARTED, RECOVERY_UPDATED, RECOVERY_COMPLETED
 *
 * The server also sends RESYNC (no id) on any destination when the client must re-read state over REST.
 */
export const TOPIC_EVENTS = {
  monitors: ['MONITOR_STATUS_CHANGED', 'METRICS_UPDATED'],
  incidents: ['INCIDENT_CREATED', 'INCIDENT_UPDATED', 'INCIDENT_RESOLVED'],
  alerts: ['ALERT_DELIVERED', 'ALERT_FAILED', 'NOTIFICATION_CREATED'],
  recovery: ['RECOVERY_STARTED', 'RECOVERY_UPDATED', 'RECOVERY_COMPLETED'],
} as const satisfies Record<string, readonly EventType[]>;

export type TopicName = keyof typeof TOPIC_EVENTS;

const DESTINATION = /^\/topic\/org\.([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\.(monitors|incidents|alerts|recovery))?$/;

export interface ParsedDestination {
  orgId: string;
  /** null = every event type */
  events: ReadonlySet<string> | null;
}

/** Parses a subscription destination; null when it is not an allowed destination. */
export function parseDestination(destination: string | undefined): ParsedDestination | null {
  if (!destination) return null;
  const m = DESTINATION.exec(destination);
  if (!m) return null;
  const topic = m[2] as TopicName | undefined;
  return { orgId: m[1]!.toLowerCase(), events: topic ? new Set<string>(TOPIC_EVENTS[topic]) : null };
}

/** Stream ids are "<ms>-<seq>"; compares them numerically. */
export function compareEventIds(a: string, b: string): number {
  const [am, as] = a.split('-');
  const [bm, bs] = b.split('-');
  const d = BigInt(am ?? '0') - BigInt(bm ?? '0');
  if (d !== 0n) return d < 0n ? -1 : 1;
  const e = BigInt(as ?? '0') - BigInt(bs ?? '0');
  return e === 0n ? 0 : e < 0n ? -1 : 1;
}

export const EVENT_ID_RE = /^\d{1,20}-\d{1,20}$/;
