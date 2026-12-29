import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { getLogger } from '../config/logger.js';
import type { Metrics } from '../ops/metrics.js';
import type { JwtService } from '../security/jwt.js';
import type { MembershipLookup } from '../security/tenant.js';
import type { RealtimeEvent } from './eventPublisher.js';
import type { RealtimeSink, ReplayResult } from './realtimeRelay.js';
import { negotiateHeartbeat, parseFrames, serializeFrame, StompProtocolError, type StompFrame } from './stompFrames.js';
import { compareEventIds, EVENT_ID_RE, parseDestination } from './topics.js';

const log = getLogger('stomp');

export interface BrokerSettings {
  path: string;
  allowedOrigins: string[];
  /** Server heart-beat (send and expected receive interval), ms. Java: 10000/10000. */
  heartbeatMs: number;
  /** A client must send CONNECT within this time. */
  connectTimeoutMs: number;
  maxSessionsPerUser: number;
  maxSubscriptionsPerSession: number;
  /** Re-check organization membership of live subscriptions this often (revoked members are disconnected). */
  membershipRecheckMs: number;
  /** Java messageSizeLimit: 16 KB per inbound message. */
  maxInboundBytes: number;
  /** Java sendBufferSizeLimit: a client this far behind is disconnected. */
  maxBufferedBytes: number;
  /** Handshake admission (per client IP rate limit); undefined = always admitted. */
  admit?: (clientIp: string) => Promise<boolean>;
  /** Which hops may set X-Forwarded-For (Express' compiled 'trust proxy' function). */
  trustProxy?: (addr: string, hop: number) => boolean;
  /** True when the user's tokens issued at `issuedAt` were revoked (logout, password change); undefined = never. */
  isRevoked?: (userId: string, issuedAt: number) => Promise<boolean>;
}

export const DEFAULT_BROKER_SETTINGS: BrokerSettings = {
  path: '/ws',
  allowedOrigins: [],
  heartbeatMs: 10_000,
  connectTimeoutMs: 10_000,
  maxSessionsPerUser: 20,
  maxSubscriptionsPerSession: 32,
  membershipRecheckMs: 60_000,
  maxInboundBytes: 16 * 1024,
  maxBufferedBytes: 512 * 1024,
};

/** Replay source for reconnecting clients (the Redis relay). */
export interface ReplaySource {
  replay(orgId: string, afterId: string, filter: ReadonlySet<string> | null): Promise<ReplayResult>;
}

interface Subscription {
  id: string;
  destination: string;
  orgId: string;
  events: ReadonlySet<string> | null;
  /** While a replay runs, live events are queued and flushed afterwards (in order, without duplicates). */
  queue: RealtimeEvent[] | null;
  lastSentId: string | null;
}

const SUPPORTED_PROTOCOLS = ['v12.stomp', 'v11.stomp', 'v10.stomp'];
const VERSIONS = ['1.2', '1.1', '1.0'];

class Session {
  readonly id = randomUUID();
  userId: string | null = null;
  /** Issue time (epoch ms) of the access token the session connected with (checked against logout/password-change revocations). */
  issuedAt = 0;
  version = '1.2';
  readonly subscriptions = new Map<string, Subscription>();
  private seq = 0;
  private lastReceived = Date.now();
  private readonly timers: NodeJS.Timeout[] = [];
  closed = false;
  /** Frames of one session are handled strictly in order (a SUBSCRIBE awaiting its membership check blocks later frames). */
  chain: Promise<void> = Promise.resolve();

  constructor(
    readonly ws: WebSocket,
    private readonly broker: StompBroker,
  ) {}

  touch() {
    this.lastReceived = Date.now();
  }

  get idleMs() {
    return Date.now() - this.lastReceived;
  }

  timer(t: NodeJS.Timeout) {
    t.unref();
    this.timers.push(t);
  }

  send(raw: string): boolean {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return false;
    if (this.ws.bufferedAmount > this.broker.settings.maxBufferedBytes) {
      log.warn({ session: this.id, buffered: this.ws.bufferedAmount }, 'Slow realtime consumer disconnected');
      this.close(1008, 'Send buffer limit exceeded');
      return false;
    }
    this.ws.send(raw);
    return true;
  }

  message(sub: Subscription, event: RealtimeEvent, extra: Record<string, string> = {}) {
    const body = JSON.stringify(event);
    const headers: Record<string, string> = {
      destination: sub.destination,
      subscription: sub.id,
      'message-id': `${this.id}-${++this.seq}`,
      'content-type': 'application/json',
      ...(event.id ? { 'x-event-id': event.id } : {}),
      ...extra,
    };
    if (this.send(serializeFrame('MESSAGE', headers, body)) && event.id) sub.lastSentId = event.id;
  }

  /** STOMP ERROR, then close: the protocol requires closing the connection after an ERROR frame. */
  error(message: string, receiptId?: string) {
    this.send(serializeFrame('ERROR', { message, ...(receiptId ? { 'receipt-id': receiptId } : {}) }, message));
    this.close(1000, message.substring(0, 100));
  }

  close(code: number, reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.terminate();
    }
    // Do not wait forever for the closing handshake of a dead peer.
    setTimeout(() => this.ws.terminate(), 2000).unref();
  }

  stopTimers() {
    for (const t of this.timers) clearTimeout(t);
  }
}

/**
 * STOMP 1.0-1.2 over WebSocket (`ws`), the server side of the dashboard's @stomp/stompjs client. Replaces Spring's
 * simple broker + StompAuthInterceptor with the same contract:
 *
 * - Endpoint `/ws`; Origin must be same-origin or in CORS_ALLOWED_ORIGINS (Spring setAllowedOrigins).
 * - CONNECT must carry `Authorization: Bearer <access token>`; the session ends when that token expires.
 * - SUBSCRIBE only to `/topic/org.<orgId>[.<topic>]` of organizations the user belongs to (checked on every
 *   SUBSCRIBE and re-checked periodically); SEND is rejected (server push only). Violations get ERROR + close.
 * - Heart-beats 10 s / 10 s, 16 KB inbound frames, slow consumers disconnected.
 * - Missed-update recovery: SUBSCRIBE may carry `x-last-event-id`; events of the organization after that id are
 *   replayed first (marked `x-replay:true`), or a RESYNC message tells the client to re-read state over REST.
 */
export class StompBroker implements RealtimeSink {
  readonly settings: BrokerSettings;
  private wss: WebSocketServer | null = null;
  private readonly sessions = new Set<Session>();
  private recheck: NodeJS.Timeout | null = null;
  private accepting = true;

  constructor(
    private readonly jwt: JwtService,
    private readonly memberships: MembershipLookup,
    private readonly replaySource: ReplaySource,
    settings: Partial<BrokerSettings> = {},
    private readonly metrics?: Metrics,
  ) {
    this.settings = { ...DEFAULT_BROKER_SETTINGS, ...settings };
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  attach(server: Server): void {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: Math.max(this.settings.maxInboundBytes * 4, 64 * 1024),
      handleProtocols: (offered) => SUPPORTED_PROTOCOLS.find((p) => offered.has(p)) ?? false,
      perMessageDeflate: false,
    });
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
    this.recheck = setInterval(() => void this.recheckMemberships(), this.settings.membershipRecheckMs);
    this.recheck.unref();
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const path = (req.url ?? '').split('?')[0];
    if (path !== this.settings.path) return reject(socket, 404, 'Not Found');
    if (!this.accepting) return reject(socket, 503, 'Service Unavailable');
    if (!this.originAllowed(req)) {
      log.warn({ origin: req.headers.origin }, 'WebSocket handshake rejected: origin not allowed');
      return reject(socket, 403, 'Forbidden');
    }
    const admit = this.settings.admit;
    if (!admit) return this.wss!.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    const ip = clientIp(req, this.settings.trustProxy);
    admit(ip).then(
      (ok) => {
        if (socket.destroyed) return;
        if (!ok) {
          log.warn({ ip }, 'WebSocket handshake rejected: rate limit');
          return reject(socket, 429, 'Too Many Requests');
        }
        if (!this.accepting) return reject(socket, 503, 'Service Unavailable');
        this.wss!.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
      },
      () => this.wss!.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws)), // limiter down: fail open
    );
  }

  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return true; // non-browser clients (no Origin header), as in Spring
    if (this.settings.allowedOrigins.includes('*') || this.settings.allowedOrigins.includes(origin)) return true;
    try {
      const host = new URL(origin).host;
      const forwarded = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0]!.trim() : undefined;
      return host === req.headers.host || (forwarded !== undefined && host === forwarded); // same origin
    } catch {
      return false;
    }
  }

  private onConnection(ws: WebSocket) {
    const s = new Session(ws, this);
    this.sessions.add(s);
    this.metrics?.realtimeSessions.set(this.sessions.size);
    s.timer(
      setTimeout(() => {
        if (s.userId === null) s.error('CONNECT frame not received in time');
      }, this.settings.connectTimeoutMs),
    );
    ws.on('message', (data, isBinary) => {
      s.touch();
      const raw = isBinary ? Buffer.from(data as Buffer).toString('utf8') : data.toString();
      if (Buffer.byteLength(raw, 'utf8') > this.settings.maxInboundBytes) return s.error('Message too large');
      let frames: StompFrame[];
      try {
        frames = parseFrames(raw).frames;
      } catch (e) {
        return s.error(e instanceof StompProtocolError ? e.message : 'Malformed frame');
      }
      for (const f of frames) {
        s.chain = s.chain.then(async () => {
          if (s.closed) return;
          try {
            await this.onFrame(s, f);
          } catch (err) {
            log.error({ err, session: s.id }, 'STOMP frame handling failed');
            s.error('Internal error');
          }
        });
      }
    });
    ws.on('close', () => this.remove(s));
    ws.on('error', (err) => {
      log.debug({ err: err.message, session: s.id }, 'WebSocket error');
      this.remove(s);
    });
  }

  private remove(s: Session) {
    s.closed = true;
    s.stopTimers();
    if (this.sessions.delete(s)) this.metrics?.realtimeSessions.set(this.sessions.size);
  }

  private async onFrame(s: Session, f: StompFrame) {
    const receipt = f.headers.receipt;
    switch (f.command) {
      case 'CONNECT':
      case 'STOMP':
        return this.onConnect(s, f);
      case 'DISCONNECT':
        if (receipt) s.send(serializeFrame('RECEIPT', { 'receipt-id': receipt }));
        return s.close(1000, 'Disconnected');
    }
    if (s.userId === null) return s.error('Not authenticated');
    switch (f.command) {
      case 'SUBSCRIBE':
        return this.onSubscribe(s, f);
      case 'UNSUBSCRIBE': {
        const id = f.headers.id ?? f.headers.destination;
        if (id) s.subscriptions.delete(id);
        break;
      }
      case 'SEND':
        return s.error('Sending is not supported');
      case 'ACK':
      case 'NACK':
      case 'BEGIN':
      case 'COMMIT':
      case 'ABORT':
        break; // auto-ack topics, no transactions: accepted and ignored
      default:
        return s.error(`Unsupported command ${f.command}`);
    }
    if (receipt) s.send(serializeFrame('RECEIPT', { 'receipt-id': receipt }));
  }

  private onConnect(s: Session, f: StompFrame) {
    if (s.userId !== null) return s.error('Already connected');
    const accepted = (f.headers['accept-version'] ?? '1.0').split(',').map((v) => v.trim());
    const version = VERSIONS.find((v) => accepted.includes(v));
    if (!version) return s.error('Supported protocol versions are 1.0 1.1 1.2');
    const header = f.headers.Authorization ?? f.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return s.error('Missing token');
    const verified = this.jwt.verify(header.substring(7).trim());
    if (!verified || verified.user.userId === null) return s.error('Invalid token');
    const userId = verified.user.userId;
    let count = 0;
    for (const other of this.sessions) if (other.userId === userId) count++;
    if (count >= this.settings.maxSessionsPerUser) return s.error('Too many realtime connections');
    s.userId = userId;
    s.issuedAt = verified.issuedAtMs;
    s.version = version;
    if (this.settings.isRevoked) {
      // Checked asynchronously so frames stay in order; a revoked token's session is closed right away.
      void this.settings.isRevoked(userId, verified.issuedAtMs).then((revoked) => {
        if (revoked && !s.closed) {
          log.info({ session: s.id, userId }, 'Revoked access token used for realtime; session closed');
          s.error('Invalid token');
        }
      });
    }
    const [sendEvery, expectEvery] = negotiateHeartbeat(f.headers['heart-beat'], this.settings.heartbeatMs, this.settings.heartbeatMs);
    s.send(
      serializeFrame('CONNECTED', {
        version,
        'heart-beat': `${sendEvery},${expectEvery}`,
        server: 'SentinelOps',
        session: s.id,
        'user-name': verified.user.email,
      }),
    );
    if (sendEvery > 0) {
      const beat = () => {
        if (s.closed) return;
        s.send('\n');
        s.timer(setTimeout(beat, sendEvery));
      };
      s.timer(setTimeout(beat, sendEvery));
    }
    if (expectEvery > 0) {
      const watch = () => {
        if (s.closed) return;
        if (s.idleMs > expectEvery * 2 + 1000) {
          log.info({ session: s.id }, 'Realtime client missed heart-beats; closing');
          return s.close(1001, 'Heart-beat timeout');
        }
        s.timer(setTimeout(watch, expectEvery));
      };
      s.timer(setTimeout(watch, expectEvery));
    }
    // The session lives no longer than its access token: the client reconnects with a fresh one.
    const ttl = verified.expiresAt.getTime() - Date.now();
    s.timer(setTimeout(() => s.error('Access token expired'), Math.max(0, Math.min(ttl, 2_147_000_000))));
  }

  private async onSubscribe(s: Session, f: StompFrame) {
    const destination = f.headers.destination;
    const id = f.headers.id ?? (s.version === '1.0' ? destination : undefined);
    if (!id) return s.error('Subscription id is required');
    const parsed = parseDestination(destination);
    if (!parsed) return s.error('Subscription destination not allowed');
    if (s.subscriptions.has(id)) return s.error('Subscription id already in use');
    if (s.subscriptions.size >= this.settings.maxSubscriptionsPerSession) return s.error('Too many subscriptions');
    const role = await this.memberships.roleOf(parsed.orgId, s.userId!);
    if (s.closed) return;
    if (role === null) {
      log.warn({ session: s.id, userId: s.userId, orgId: parsed.orgId }, 'Unauthorized realtime subscription rejected');
      return s.error('Not a member of this organization');
    }
    const lastEventId = f.headers['x-last-event-id'];
    const replaying = lastEventId !== undefined && EVENT_ID_RE.test(lastEventId);
    const sub: Subscription = { id, destination: destination!, orgId: parsed.orgId, events: parsed.events, queue: replaying ? [] : null, lastSentId: null };
    s.subscriptions.set(id, sub);
    if (f.headers.receipt) s.send(serializeFrame('RECEIPT', { 'receipt-id': f.headers.receipt }));
    if (!replaying) return;
    const result = await this.replaySource.replay(parsed.orgId, lastEventId, parsed.events);
    if (s.closed || s.subscriptions.get(id) !== sub) return;
    let cursor = lastEventId;
    if ('events' in result) {
      for (const e of result.events) {
        s.message(sub, e, { 'x-replay': 'true' });
        if (e.id) cursor = e.id;
      }
      this.metrics?.realtimeMessages.inc({ outcome: 'replayed' }, result.events.length);
    } else {
      s.message(sub, resyncEvent(parsed.orgId, result.resync));
    }
    const queued = sub.queue ?? [];
    sub.queue = null;
    for (const e of queued) {
      if (e.id && compareEventIds(e.id, cursor) <= 0) continue; // already replayed
      s.message(sub, e);
    }
  }

  // ------------------------------------------------------------------ RealtimeSink

  deliver(event: RealtimeEvent): void {
    for (const s of this.sessions) {
      if (s.closed || s.userId === null) continue;
      for (const sub of s.subscriptions.values()) {
        if (sub.orgId !== event.organizationId) continue;
        if (sub.events && !sub.events.has(event.type)) continue;
        if (sub.queue) sub.queue.push(event);
        else s.message(sub, event);
      }
    }
  }

  resyncAll(reason: string): void {
    for (const s of this.sessions) {
      if (s.closed || s.userId === null) continue;
      for (const sub of s.subscriptions.values()) s.message(sub, resyncEvent(sub.orgId, reason));
    }
  }

  private async recheckMemberships() {
    for (const s of this.sessions) {
      if (s.closed || s.userId === null) continue;
      if (this.settings.isRevoked && (await this.settings.isRevoked(s.userId, s.issuedAt))) {
        log.info({ session: s.id, userId: s.userId }, 'Access token revoked; realtime session closed');
        s.error('Session revoked');
        continue;
      }
      for (const orgId of new Set([...s.subscriptions.values()].map((x) => x.orgId))) {
        try {
          if ((await this.memberships.roleOf(orgId, s.userId)) === null) {
            log.info({ session: s.id, userId: s.userId, orgId }, 'Membership revoked; realtime session closed');
            s.error('Membership revoked');
            break;
          }
        } catch (e) {
          log.debug({ err: (e as Error).message }, 'Membership re-check failed; will retry');
        }
      }
    }
  }

  /** Graceful shutdown: refuse new handshakes and close sessions with 1001 so clients reconnect elsewhere. */
  async close(): Promise<void> {
    this.accepting = false;
    if (this.recheck) clearInterval(this.recheck);
    for (const s of this.sessions) s.close(1001, 'Server shutting down');
    const deadline = Date.now() + 3000;
    while (this.sessions.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    for (const s of this.sessions) s.ws.terminate();
    this.wss?.close();
  }
}

function resyncEvent(orgId: string, reason: string) {
  return { type: 'RESYNC', organizationId: orgId, payload: { reason }, occurredAt: new Date().toISOString() } as unknown as RealtimeEvent;
}

/** Client address as Express computes it: walk X-Forwarded-For from the nearest hop while hops are trusted. */
export function clientIp(req: IncomingMessage, trust?: (addr: string, hop: number) => boolean): string {
  const remote = req.socket.remoteAddress ?? 'unknown';
  if (!trust) return remote;
  const header = req.headers['x-forwarded-for'];
  const forwarded = (Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').map((x) => x.trim()).filter(Boolean).reverse();
  const chain = [remote, ...forwarded];
  for (let i = 0; i < chain.length - 1; i++) if (!trust(chain[i]!, i)) return chain[i]!;
  return chain[chain.length - 1]!;
}

function reject(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}
