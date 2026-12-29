import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';

import { compareEventIds, EventCursor, InvalidationBatcher, tokenExpiresWithin } from '@/realtime/eventStream';
import { mockApi, renderApp, ORG_ID } from './utils';

const actNow = (fn: () => void) => act(fn);

// ------------------------------------------------------------------ a controllable stand-in for @stomp/stompjs

interface FakeSub {
  destination: string;
  callback: (m: { body: string; headers: Record<string, string> }) => void;
  headers: Record<string, string>;
}
interface FakeConfig {
  beforeConnect: () => Promise<void>;
  onConnect: () => void;
  onWebSocketClose: () => void;
  onStompError: () => void;
}
const { FakeClient, clients } = vi.hoisted(() => {
  const clients: FakeClient[] = [];
  class FakeClient {
    connectHeaders: Record<string, string> = {};
    subs: FakeSub[] = [];
    active = false;
    constructor(readonly config: FakeConfig) {
      clients.push(this);
    }
    activate() {
      this.active = true;
    }
    async deactivate() {
      this.active = false;
    }
    subscribe(destination: string, callback: FakeSub['callback'], headers: Record<string, string> = {}) {
      this.subs.push({ destination, callback, headers });
      return { unsubscribe() {} };
    }
    /** Simulates a (re)connection: beforeConnect, CONNECTED, then the provider subscribes. */
    async connect() {
      await this.config.beforeConnect();
      actNow(() => this.config.onConnect());
    }
    deliver(event: Record<string, unknown>, headers: Record<string, string> = {}) {
      const sub = this.subs.at(-1)!;
      actNow(() => sub.callback({ body: JSON.stringify(event), headers }));
    }
    drop() {
      actNow(() => this.config.onWebSocketClose());
    }
  }
  return { FakeClient, clients };
});
vi.mock('@stomp/stompjs', () => ({ Client: FakeClient }));

const overview = {
  totalMonitors: 1,
  up: 1,
  degraded: 0,
  down: 0,
  paused: 0,
  pending: 0,
  openIncidents: 0,
  uptime24h: 1,
  avgLatency24h: 10,
  failedChecks24h: 0,
  totalChecks24h: 10,
  recovery: {
    total: 0,
    succeeded: 0,
    failed: 0,
    escalated: 0,
    active: 0,
    successRate: null,
    avgAttempts: null,
    avgDurationSeconds: null,
  },
  recentIncidents: [],
  recentChecks: [],
  monitorNames: {},
};
const series = {
  range: { from: '', to: '', bucketSeconds: 900, source: 'raw' },
  summary: {
    totalChecks: 0,
    successful: 0,
    degraded: 0,
    failed: 0,
    uptime: null,
    errorRate: null,
    downtimeSeconds: 0,
    avg: null,
    p50: null,
    p95: null,
    p99: null,
    max: null,
  },
  series: [],
};

function jwtExpiringIn(seconds: number) {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'HS256' })}.${b64({ sub: 'u', exp: Math.floor(Date.now() / 1000) + seconds })}.sig`;
}

describe('realtime event logic', () => {
  it('orders stream ids numerically', () => {
    expect(compareEventIds('10-0', '9-0')).toBe(1);
    expect(compareEventIds('9-2', '9-10')).toBe(-1);
    expect(compareEventIds('7-7', '7-7')).toBe(0);
  });

  it('tracks the newest id, drops duplicates and tolerates out-of-order arrival', () => {
    const c = new EventCursor();
    const ev = (id: string) => ({
      id,
      type: 'INCIDENT_UPDATED',
      organizationId: ORG_ID,
      payload: {},
      occurredAt: '',
    });
    expect(c.accept(ev('5-0')).kind).toBe('event');
    expect(c.accept(ev('7-0')).kind).toBe('event');
    expect(c.accept(ev('6-0')).kind).toBe('event'); // late, still processed (it only triggers a re-read)
    expect(c.lastId).toBe('7-0');
    expect(c.accept(ev('6-0')).kind).toBe('duplicate');
    expect(
      c.accept({
        type: 'RESYNC',
        organizationId: ORG_ID,
        payload: { reason: 'gap' },
      }).kind,
    ).toBe('resync');
    expect(c.accept({ type: 'SOMETHING_ELSE', organizationId: ORG_ID }).kind).toBe('invalid');
    expect(c.accept('nope').kind).toBe('invalid');
    expect(c.lastId).toBe('7-0');
  });

  it('forgets the oldest ids beyond its capacity', () => {
    const c = new EventCursor(3);
    for (let i = 1; i <= 5; i++)
      c.accept({
        id: `${i}-0`,
        type: 'METRICS_UPDATED',
        organizationId: ORG_ID,
        payload: {},
        occurredAt: '',
      });
    expect(
      c.accept({
        id: '1-0',
        type: 'METRICS_UPDATED',
        organizationId: ORG_ID,
        payload: {},
        occurredAt: '',
      }).kind,
    ).toBe('event');
    expect(
      c.accept({
        id: '5-0',
        type: 'METRICS_UPDATED',
        organizationId: ORG_ID,
        payload: {},
        occurredAt: '',
      }).kind,
    ).toBe('duplicate');
  });

  it('coalesces bursts of invalidations into one refresh per query', () => {
    vi.useFakeTimers();
    try {
      const flushed: (string[][] | 'all')[] = [];
      const b = new InvalidationBatcher((k) => flushed.push(k), 300);
      for (let i = 0; i < 50; i++) b.add([['monitors'], ['overview']]);
      b.add([['incidents']]);
      expect(flushed).toHaveLength(0);
      vi.advanceTimersByTime(300);
      expect(flushed).toEqual([[['monitors'], ['overview'], ['incidents']]]);
      b.add([['monitors']]);
      b.add('all');
      vi.advanceTimersByTime(300);
      expect(flushed[1]).toBe('all');
      b.add([['x']]);
      b.dispose();
      vi.advanceTimersByTime(1000);
      expect(flushed).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('detects access tokens that are missing, unreadable or about to expire', () => {
    expect(tokenExpiresWithin(null, 0)).toBe(true);
    expect(tokenExpiresWithin('garbage', 0)).toBe(true);
    expect(tokenExpiresWithin(jwtExpiringIn(10), 30_000)).toBe(true);
    expect(tokenExpiresWithin(jwtExpiringIn(600), 30_000)).toBe(false);
  });
});

describe('RealtimeProvider with the live dashboard', () => {
  beforeAll(() => {
    (globalThis as unknown as { WebSocket?: unknown }).WebSocket = class {};
  });
  afterAll(() => {
    (globalThis as unknown as { WebSocket?: unknown }).WebSocket = undefined;
  });

  it('subscribes to the organization, refreshes queries on events, replays after reconnect and falls back to polling', async () => {
    clients.length = 0;
    let refreshes = 0;
    let token = jwtExpiringIn(5); // about to expire: must be refreshed before connecting
    const calls = mockApi({
      'POST /api/auth/refresh': () => {
        refreshes++;
        token = jwtExpiringIn(900);
        return {
          body: {
            accessToken: token,
            expiresIn: 900,
            user: {
              id: 'u',
              email: 'a@b.c',
              fullName: 'A',
              emailVerified: true,
              theme: 'dark',
              notifyEmail: true,
              notifyInApp: true,
              createdAt: '',
            },
            defaultOrganizationId: ORG_ID,
          },
        };
      },
      'GET /api/analytics/overview': () => ({ body: overview }),
      'GET /api/analytics/uptime': () => ({ body: series }),
      'GET /api/analytics/latency': () => ({ body: series }),
    });
    renderApp('/');
    await screen.findByTestId('overview-stats');
    const indicator = screen.getByTestId('realtime-indicator');
    expect(indicator).toHaveTextContent('Connecting');
    await waitFor(() => expect(clients.length).toBeGreaterThan(0));
    const client = clients.at(-1)!;
    const overviewCalls = () => calls.filter((c) => c.path === '/api/analytics/overview').length;

    // 1) connect: fresh token in the CONNECT headers, subscription to the Java-compatible org topic
    const refreshesBefore = refreshes;
    const { session } = await import('@/api/client');
    session.accessToken = jwtExpiringIn(5);
    await client.connect();
    expect(refreshes).toBe(refreshesBefore + 1);
    expect(client.connectHeaders.Authorization).toBe(`Bearer ${token}`);
    expect(client.subs[0]!.destination).toBe(`/topic/org.${ORG_ID}`);
    expect(client.subs[0]!.headers).toEqual({});
    await waitFor(() => expect(indicator).toHaveTextContent('Live'));
    expect(indicator).toHaveAttribute('data-status', 'live');

    // 2) an incident event re-reads the overview; a duplicate of it does not
    const n0 = overviewCalls();
    client.deliver({
      id: '100-0',
      type: 'INCIDENT_CREATED',
      organizationId: ORG_ID,
      payload: { title: 'Payments down' },
      occurredAt: '',
    });
    await waitFor(() => expect(overviewCalls()).toBe(n0 + 1));
    expect(await screen.findByText('Incident opened: Payments down')).toBeInTheDocument();
    client.deliver({
      id: '100-0',
      type: 'INCIDENT_CREATED',
      organizationId: ORG_ID,
      payload: { title: 'Payments down' },
      occurredAt: '',
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(overviewCalls()).toBe(n0 + 1);

    // 3) connection drops -> "Reconnecting"; on reconnect the last seen id is sent so the server replays the gap
    client.drop();
    expect(indicator).toHaveTextContent('Reconnecting');
    await client.connect();
    expect(client.subs[1]!.headers).toEqual({ 'x-last-event-id': '100-0' });
    expect(refreshes).toBe(refreshesBefore + 1); // token still valid: no extra refresh
    await waitFor(() => expect(indicator).toHaveTextContent('Live'));

    // 4) replayed events refresh data but do not toast; RESYNC refreshes everything
    const n1 = overviewCalls();
    client.deliver(
      {
        id: '101-0',
        type: 'RECOVERY_COMPLETED',
        organizationId: ORG_ID,
        payload: { status: 'SUCCEEDED' },
        occurredAt: '',
      },
      { 'x-replay': 'true' },
    );
    await waitFor(() => expect(overviewCalls()).toBe(n1 + 1));
    expect(screen.queryByText('Automatic recovery succeeded')).not.toBeInTheDocument();
    client.deliver({
      type: 'RESYNC',
      organizationId: ORG_ID,
      payload: { reason: 'redis-reconnected' },
      occurredAt: '',
    });
    await waitFor(() => expect(overviewCalls()).toBe(n1 + 2));

    // 5) repeated failures -> polling fallback (queries poll again)
    client.drop();
    client.drop();
    client.drop();
    expect(indicator).toHaveTextContent('Polling');
    expect(indicator).toHaveAttribute('data-status', 'polling');
  });
});
