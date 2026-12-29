import type { Server } from 'node:http';
import { WebSocket } from 'ws';
import { startHttpServer } from '../../src/bootstrap/server.js';
import type { ModuleOverrides } from '../../src/bootstrap/modules.js';
import { startRealtime, type Realtime } from '../../src/realtime/realtimeModule.js';
import type { BrokerSettings } from '../../src/realtime/stompBroker.js';
import { parseFrames, serializeFrame, type StompFrame } from '../../src/realtime/stompFrames.js';
import { createTestApp, type TestApp } from './app.js';
import { freePort, sleep } from './wait.js';

export interface ApiNode extends TestApp {
  server: Server;
  port: number;
  wsUrl: string;
  realtime: Realtime;
}

/** A real API node: HTTP server on a free port + STOMP broker + Redis relay (production wiring). */
export async function startApiNode(
  extraEnv: Record<string, string> = {},
  broker: Partial<BrokerSettings> = {},
  overrides: ModuleOverrides = {},
): Promise<ApiNode> {
  const port = extraEnv.SERVER_PORT ? Number(extraEnv.SERVER_PORT) : await freePort();
  const t = createTestApp({ SERVER_PORT: String(port), SENTINELOPS_ROLE: 'api', ...extraEnv }, overrides);
  const server = await startHttpServer(t.ctx, t.app);
  const realtime = await startRealtime(t.ctx, t.modules, server, broker, t.app.get('trust proxy fn') as (addr: string, hop: number) => boolean);
  return { ...t, server, port, wsUrl: `ws://127.0.0.1:${port}/ws`, realtime };
}

/**
 * A minimal raw STOMP client (protocol-level assertions: exact frames, ERRORs, close codes, heart-beats).
 * The dashboard's real client (@stomp/stompjs) is exercised separately.
 */
export class RawStomp {
  readonly frames: StompFrame[] = [];
  closeCode: number | null = null;
  closeReason = '';
  heartbeats = 0;
  private waiters: (() => void)[] = [];

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const parsed = parseFrames(data.toString());
      this.heartbeats += parsed.heartbeats;
      this.frames.push(...parsed.frames);
      this.wake();
    });
    ws.on('close', (code, reason) => {
      this.closeCode = code;
      this.closeReason = reason.toString();
      this.wake();
    });
    ws.on('error', () => this.wake());
  }

  static open(url: string, opts: { origin?: string; protocols?: string[]; headers?: Record<string, string> } = {}): Promise<RawStomp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, opts.protocols ?? ['v12.stomp', 'v11.stomp', 'v10.stomp'], { ...(opts.origin ? { origin: opts.origin } : {}), headers: opts.headers });
      const c = new RawStomp(ws);
      ws.once('open', () => resolve(c));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once('error', reject);
    });
  }

  /** Opens a socket and sends CONNECT with the given token; resolves after CONNECTED or ERROR. */
  static async connect(url: string, token: string | null, headers: Record<string, string> = {}): Promise<RawStomp> {
    const c = await RawStomp.open(url);
    c.send('CONNECT', { 'accept-version': '1.2,1.1,1.0', host: 'sentinelops', 'heart-beat': '0,0', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers });
    await c.waitFor((f) => f.command === 'CONNECTED' || f.command === 'ERROR', 'CONNECTED/ERROR');
    return c;
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const fn of w) fn();
  }

  send(command: string, headers: Record<string, string> = {}, body = '') {
    this.ws.send(serializeFrame(command, headers, body));
  }

  raw(text: string) {
    this.ws.send(text);
  }

  subscribe(destination: string, id = 'sub-0', extra: Record<string, string> = {}) {
    this.send('SUBSCRIBE', { id, destination, receipt: `r-${id}`, ...extra });
  }

  async subscribed(destination: string, id = 'sub-0', extra: Record<string, string> = {}) {
    this.subscribe(destination, id, extra);
    const f = await this.waitFor((x) => (x.command === 'RECEIPT' && x.headers['receipt-id'] === `r-${id}`) || x.command === 'ERROR', 'receipt');
    if (f.command === 'ERROR') throw new Error(`subscribe failed: ${f.headers.message}`);
  }

  get connected() {
    return this.frames.some((f) => f.command === 'CONNECTED');
  }

  get error(): StompFrame | undefined {
    return this.frames.find((f) => f.command === 'ERROR');
  }

  messages(): { headers: Record<string, string>; event: { id?: string; type: string; organizationId: string; payload: Record<string, unknown> } }[] {
    return this.frames.filter((f) => f.command === 'MESSAGE').map((f) => ({ headers: f.headers, event: JSON.parse(f.body) }));
  }

  events(type?: string) {
    return this.messages()
      .map((m) => m.event)
      .filter((e) => !type || e.type === type);
  }

  async waitFor(pred: (f: StompFrame) => boolean, label: string, timeoutMs = 10_000): Promise<StompFrame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.frames.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}; frames: ${JSON.stringify(this.frames.map((f) => [f.command, f.headers.message ?? '']))}`);
      await Promise.race([new Promise<void>((r) => this.waiters.push(r)), sleep(100)]);
    }
  }

  async waitForEvent(type: string, n = 1, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const list = this.events(type);
      if (list.length >= n) return list;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${n}x ${type}; got ${JSON.stringify(this.events().map((e) => e.type))}`);
      await Promise.race([new Promise<void>((r) => this.waiters.push(r)), sleep(100)]);
    }
  }

  async waitClosed(timeoutMs = 10_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (this.closeCode === null) {
      if (Date.now() > deadline) throw new Error('socket not closed');
      await Promise.race([new Promise<void>((r) => this.waiters.push(r)), sleep(100)]);
    }
    return this.closeCode;
  }

  close() {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
  }
}
