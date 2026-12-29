import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { Redis } from 'ioredis';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until `ok` accepts its value (or fails with the last value). */
export async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000, label = 'condition'): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x))}`);
    await sleep(50);
  }
}

export async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

export const hasRedisServer = spawnSync('redis-server', ['--version']).status === 0;

/** A dedicated, killable redis-server process (to simulate Redis outages without touching the shared instance). */
export class RedisProcess {
  private proc: ChildProcess | null = null;
  constructor(readonly port: number) {}

  async start() {
    this.proc = spawn('redis-server', ['--port', String(this.port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    const probe = new Redis({ host: '127.0.0.1', port: this.port, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    probe.on('error', () => {});
    await until(
      async () => {
        try {
          if (probe.status !== 'ready') await probe.connect().catch(() => undefined);
          return await probe.ping();
        } catch {
          return 'no';
        }
      },
      (p) => p === 'PONG',
      10_000,
      'redis up',
    );
    probe.disconnect();
  }

  async stop() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    p.kill('SIGKILL');
    await new Promise((r) => p.once('exit', r));
  }
}
