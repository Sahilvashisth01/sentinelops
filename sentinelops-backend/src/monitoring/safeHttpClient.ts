import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction, Socket } from 'node:net';
import type { Readable } from 'node:stream';
import axios, { type AxiosInstance } from 'axios';
import { SsrfBlockedError, type SsrfGuard } from '../security/ssrf.js';
import { ConnectTimeoutError, RequestTimeoutError, ResponseTooLargeError } from './failure.js';
import { validateHeader } from './headers.js';

export const USER_AGENT = 'SentinelOps-Monitor/1.0 (+https://sentinelops.dev)';
const BODY_CAPTURE_LIMIT = 64 * 1024;

export interface ProbeRequest {
  url: string;
  method: 'GET' | 'HEAD' | 'POST';
  headers: Record<string, string>;
  body: string | null;
  timeoutMs: number;
  followRedirects: boolean;
}

/** Raw outcome of an HTTP exchange that produced a response. `body` holds at most the capture limit. */
export interface ProbeResponse {
  status: number;
  elapsedMs: number;
  sizeBytes: number;
  body: string;
  contentType: string | null;
  finalUrl: string;
  redirects: number;
  redirectLocation: string | null;
}

/** DNS lookup strategy; the system resolver in production, replaceable in tests to simulate rebinding. */
export type HostLookup = (host: string) => Promise<string[]>;

const systemLookup: HostLookup = (host) =>
  new Promise((resolve, reject) => {
    dnsLookup(host, { all: true, verbatim: true }, (err, addrs: LookupAddress[]) => (err ? reject(err) : resolve(addrs.map((a) => a.address))));
  });

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * The only HTTP client used for tenant-controlled destinations (Node port of the Java SafeHttpClient). It cannot
 * bypass SSRF checks:
 *  - every URL, and every redirect hop, passes `SsrfGuard.validateUrl`;
 *  - DNS resolution goes through a validating `lookup` hook on the sockets' agent, so the addresses that are
 *    actually connected to are the ones that were checked (no DNS-rebinding window between check and use);
 *  - no proxy, redirects are never followed by axios itself (`maxRedirects: 0`);
 *  - connect timeout, whole-request deadline and a hard response-size limit are always applied.
 */
export class SafeHttpClient {
  private readonly http: AxiosInstance;
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  constructor(
    private readonly guard: SsrfGuard,
    private readonly connectTimeoutMs: number,
    private readonly maxResponseBytes: number,
    private readonly maxRedirects: number,
    dns: HostLookup = systemLookup,
  ) {
    const lookup = ((hostname: string, options: { all?: boolean } | number, cb: LookupCb) => {
      const all = typeof options === 'object' && options !== null && options.all === true;
      dns(hostname)
        .then((addresses) => {
          guard.checkResolved(hostname, addresses);
          if (all) cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
          else cb(null, addresses[0]!, addresses[0]!.includes(':') ? 6 : 4);
        })
        .catch((err: NodeJS.ErrnoException) => cb(err, all ? [] : '', 4));
    }) as unknown as LookupFunction;
    const common = { keepAlive: true, maxSockets: 500, maxFreeSockets: 64, timeout: 30_000, lookup, scheduling: 'lifo' as const };
    const connectTimeout = connectTimeoutMs;
    const arm = (socket: Socket) => {
      if (socket.connecting) {
        const timer = setTimeout(() => socket.destroy(new ConnectTimeoutError(connectTimeout)), connectTimeout);
        timer.unref();
        socket.once('connect', () => clearTimeout(timer));
        socket.once('close', () => clearTimeout(timer));
      }
      return socket;
    };
    class TimedHttpAgent extends http.Agent {
      override createConnection(...args: Parameters<http.Agent['createConnection']>) {
        return arm(super.createConnection(...args) as Socket);
      }
    }
    class TimedHttpsAgent extends https.Agent {
      override createConnection(...args: Parameters<https.Agent['createConnection']>) {
        return arm(super.createConnection(...args) as Socket);
      }
    }
    this.httpAgent = new TimedHttpAgent(common);
    this.httpsAgent = new TimedHttpsAgent(common);
    this.http = axios.create({
      httpAgent: this.httpAgent,
      httpsAgent: this.httpsAgent,
      proxy: false,
      maxRedirects: 0,
      decompress: true,
      responseType: 'stream',
      validateStatus: () => true,
      maxContentLength: -1,
      maxBodyLength: 1024 * 1024,
      transitional: { clarifyTimeoutError: true },
    });
  }

  /**
   * Executes the request until completion or the deadline. Network-level failures are thrown (and later classified);
   * any HTTP response, including 4xx/5xx, is returned.
   */
  async execute(req: ProbeRequest): Promise<ProbeResponse> {
    const start = performance.now();
    let url = req.url;
    let redirects = 0;
    for (;;) {
      const target = this.guard.validateUrl(url).url;
      const remaining = req.timeoutMs - (performance.now() - start);
      if (remaining <= 0) throw new RequestTimeoutError();
      const resp = await this.once(target, req, redirects === 0 ? req.method : 'GET', remaining, start);
      const isRedirect = resp.status >= 300 && resp.status < 400 && resp.redirectLocation !== null;
      if (!isRedirect || !req.followRedirects) return { ...resp, finalUrl: target.toString(), redirects };
      if (++redirects > this.maxRedirects) throw new SsrfBlockedError('Too many redirects');
      url = new URL(resp.redirectLocation!, target).toString(); // re-validated at the top of the loop
    }
  }

  private async once(target: URL, req: ProbeRequest, method: string, timeoutMs: number, start: number): Promise<ProbeResponse> {
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip, deflate' };
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      validateHeader(k, v);
      headers[k] = v;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new RequestTimeoutError()), Math.max(1, Math.floor(timeoutMs)));
    try {
      const res = await this.http.request<Readable>({
        url: target.toString(),
        method,
        headers,
        data: method === 'POST' && req.body != null ? req.body : undefined,
        signal: controller.signal,
      }).catch((err: unknown) => {
        throw controller.signal.aborted ? new RequestTimeoutError() : err;
      });
      const location = typeof res.headers.location === 'string' ? res.headers.location : null;
      const contentType = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : null;
      const { size, body } = await this.readBody(res.data, controller);
      return {
        status: res.status,
        elapsedMs: Math.round(performance.now() - start),
        sizeBytes: size,
        body,
        contentType,
        finalUrl: target.toString(),
        redirects: 0,
        redirectLocation: location,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private readBody(stream: Readable, controller: AbortController): Promise<{ size: number; body: string }> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      let captured = 0;
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        stream.destroy();
        reject(err);
      };
      const onAbort = () => fail(new RequestTimeoutError());
      if (controller.signal.aborted) return onAbort();
      controller.signal.addEventListener('abort', onAbort, { once: true });
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (captured < BODY_CAPTURE_LIMIT) {
          const part = chunk.subarray(0, BODY_CAPTURE_LIMIT - captured);
          chunks.push(part);
          captured += part.length;
        }
        if (size > this.maxResponseBytes) fail(new ResponseTooLargeError(this.maxResponseBytes));
      });
      stream.once('error', (err) => fail(controller.signal.aborted ? new RequestTimeoutError() : err));
      stream.once('end', () => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener('abort', onAbort);
        resolve({ size, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
  }

  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}
