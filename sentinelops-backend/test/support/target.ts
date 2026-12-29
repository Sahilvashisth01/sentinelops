import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { gzipSync } from 'node:zlib';

/** Programmable fake API (WireMock replacement) for monitoring tests. */
export interface Stub {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  delayMs?: number;
  /** Destroy the socket without a response. */
  reset?: boolean;
  /** Stream this many bytes. */
  bytes?: number;
  gzip?: boolean;
}

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export class TargetServer {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly stubs = new Map<string, Stub | ((n: number) => Stub)>();
  private readonly counts = new Map<string, number>();
  readonly requests: Recorded[] = [];
  port = 0;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  url(path: string): string {
    return `http://localhost:${this.port}${path}`;
  }

  /** Stub a path (exact match without query). A function stub receives the 1-based call number. */
  on(path: string, stub: Stub | ((n: number) => Stub)): void {
    this.stubs.set(path, stub);
    this.counts.set(path, 0);
  }

  hits(path: string): number {
    return this.requests.filter((r) => r.path === path).length;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? '/').split('?')[0]!;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    this.requests.push({ method: req.method ?? '', path, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const n = (this.counts.get(path) ?? 0) + 1;
    this.counts.set(path, n);
    const def = this.stubs.get(path);
    const stub: Stub = typeof def === 'function' ? def(n) : def ?? { status: 404, body: 'no stub' };
    if (stub.delayMs) await new Promise((r) => setTimeout(r, stub.delayMs));
    if (stub.reset) {
      req.socket.destroy();
      return;
    }
    const headers: Record<string, string> = { ...(stub.headers ?? {}) };
    if (stub.bytes !== undefined) {
      res.writeHead(stub.status ?? 200, { 'content-type': 'application/octet-stream', ...headers });
      const chunk = Buffer.alloc(16 * 1024, 97);
      let sent = 0;
      const pump = () => {
        while (sent < stub.bytes!) {
          const part = chunk.subarray(0, Math.min(chunk.length, stub.bytes! - sent));
          sent += part.length;
          if (!res.write(part)) return void res.once('drain', pump);
        }
        res.end();
      };
      res.on('close', () => (sent = stub.bytes!));
      return pump();
    }
    let payload: Buffer = Buffer.from(stub.body ?? '');
    if (stub.gzip) {
      payload = gzipSync(payload);
      headers['content-encoding'] = 'gzip';
    }
    res.writeHead(stub.status ?? 200, { 'content-type': 'text/plain', ...headers });
    res.end(req.method === 'HEAD' ? undefined : payload);
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
