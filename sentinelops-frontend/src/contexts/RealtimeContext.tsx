import * as React from 'react';
import { Client } from '@stomp/stompjs';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { session } from '@/api/client';
import { useAuth } from './AuthContext';
import { EventCursor, INVALIDATIONS, InvalidationBatcher, tokenExpiresWithin, type RealtimeStatus } from '@/realtime/eventStream';
import type { RealtimeEvent } from '@/types';

interface RealtimeState {
  /** True while the socket is live; queries stop polling then. */
  connected: boolean;
  status: RealtimeStatus;
  lastEvent: RealtimeEvent | null;
  /** Polling interval for queries: disabled while the socket is live, 15s fallback otherwise. */
  pollInterval: number | false;
}

const RealtimeContext = React.createContext<RealtimeState>({ connected: false, status: 'polling', lastEvent: null, pollInterval: 15000 });

/** After this many failed (re)connection attempts in a row the header shows "Polling" (retries continue). */
const FAILURES_BEFORE_POLLING = 3;
/** Refresh the access token before (re)connecting when it expires within this margin. */
const TOKEN_REFRESH_MARGIN_MS = 30_000;

export function RealtimeProvider({ children }: { children: React.ReactNode }) {
  const { status: authStatus, currentOrg } = useAuth();
  const qc = useQueryClient();
  const [status, setStatus] = React.useState<RealtimeStatus>(typeof WebSocket === 'undefined' ? 'polling' : 'connecting');
  const [lastEvent, setLastEvent] = React.useState<RealtimeEvent | null>(null);

  React.useEffect(() => {
    if (authStatus !== 'authenticated' || !currentOrg) return;
    if (typeof WebSocket === 'undefined') {
      setStatus('polling');
      return;
    }
    const orgId = currentOrg.id;
    const cursor = new EventCursor();
    const batcher = new InvalidationBatcher((keys) => {
      if (keys === 'all') void qc.invalidateQueries();
      else keys.forEach((key) => void qc.invalidateQueries({ queryKey: key }));
    });
    let everConnected = false;
    let failures = 0;
    setStatus('connecting');
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const client = new Client({
      brokerURL: `${proto}://${window.location.host}/ws`,
      reconnectDelay: 5000,
      heartbeatIncoming: 10000,
      heartbeatOutgoing: 10000,
      beforeConnect: async () => {
        // The server ends a session when its access token expires; reconnect with a fresh one.
        if (tokenExpiresWithin(session.accessToken, TOKEN_REFRESH_MARGIN_MS)) await session.refresh();
        client.connectHeaders = { Authorization: `Bearer ${session.accessToken ?? ''}` };
      },
      onConnect: () => {
        failures = 0;
        setStatus('live');
        // Ask the server to replay what was missed while disconnected (or to tell us to resync).
        const headers: Record<string, string> = cursor.lastId ? { 'x-last-event-id': cursor.lastId } : {};
        client.subscribe(
          `/topic/org.${orgId}`,
          (msg) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(msg.body);
            } catch {
              return; // ignore malformed
            }
            const { kind, event } = cursor.accept(parsed);
            if (!event || kind === 'invalid' || kind === 'duplicate') return;
            setLastEvent(event);
            if (kind === 'resync') {
              batcher.add('all');
              return;
            }
            const keys = INVALIDATIONS[event.type as keyof typeof INVALIDATIONS];
            if (keys) batcher.add(keys);
            if (msg.headers['x-replay'] === 'true') return; // no toast storm for replayed history
            notify(event);
          },
          headers,
        );
        // Reconnected without any cursor: nothing to replay from, so re-read everything once.
        if (everConnected && !cursor.lastId) batcher.add('all');
        everConnected = true;
      },
      onWebSocketClose: () => {
        failures++;
        setStatus(failures >= FAILURES_BEFORE_POLLING ? 'polling' : everConnected ? 'reconnecting' : 'connecting');
      },
      onStompError: () => setStatus((s) => (s === 'live' ? 'reconnecting' : s)),
    });
    client.activate();
    return () => {
      batcher.dispose();
      void client.deactivate();
    };
  }, [authStatus, currentOrg, qc]);

  const connected = status === 'live';
  return (
    <RealtimeContext.Provider value={{ connected, status, lastEvent, pollInterval: connected ? false : 15000 }}>
      {children}
    </RealtimeContext.Provider>
  );
}

function notify(event: RealtimeEvent) {
  const p = event.payload;
  switch (event.type) {
    case 'INCIDENT_CREATED':
      toast.error(`Incident opened: ${String(p.title ?? '')}`);
      break;
    case 'INCIDENT_RESOLVED':
      toast.success(`Incident resolved: ${String(p.title ?? '')}`);
      break;
    case 'RECOVERY_COMPLETED':
      if (p.status === 'SUCCEEDED') toast.success('Automatic recovery succeeded');
      else if (p.status === 'FAILED' || p.status === 'ESCALATED') toast.error(`Automatic recovery ${String(p.status).toLowerCase()}`);
      break;
    case 'ALERT_FAILED':
      if (p.exhausted === true) toast.error(`Alert delivery to ${String(p.channel ?? 'channel')} failed`);
      break;
  }
}

export const useRealtime = () => React.useContext(RealtimeContext);
