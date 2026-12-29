import { getLogger } from '../config/logger.js';

const log = getLogger('lifecycle');

type Stopper = () => Promise<void> | void;

/**
 * Ordered shutdown hooks plus non-overlapping background loops. On shutdown, loops stop scheduling new
 * iterations, in-flight iterations are awaited (bounded by the shutdown timeout), then resources registered
 * earlier are closed last (reverse registration order) - e.g. HTTP server, workers, then Redis, then Prisma.
 */
export class Lifecycle {
  private readonly stoppers: { name: string; stop: Stopper }[] = [];
  private readonly loops = new Set<BackgroundLoop>();
  private stopping: Promise<void> | null = null;

  get isStopping(): boolean {
    return this.stopping !== null;
  }

  onStop(name: string, stop: Stopper): void {
    this.stoppers.push({ name, stop });
  }

  /**
   * Runs `fn` every `intervalMs` after the previous run completes (fixed delay, like Spring's
   * `@Scheduled(fixedDelay)`), starting after `initialDelayMs`. Errors are logged, never fatal.
   */
  loop(name: string, intervalMs: number, fn: () => Promise<void>, initialDelayMs = intervalMs): BackgroundLoop {
    const l = new BackgroundLoop(name, intervalMs, fn, initialDelayMs);
    this.loops.add(l);
    l.start();
    return l;
  }

  async shutdown(timeoutMs: number): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      log.info('Graceful shutdown started');
      const deadline = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref());
      await Promise.race([Promise.all([...this.loops].map((l) => l.stop())), deadline]);
      for (const { name, stop } of [...this.stoppers].reverse()) {
        try {
          await Promise.race([Promise.resolve(stop()), deadline]);
        } catch (e) {
          log.error({ err: e, component: name }, 'Error during shutdown');
        }
      }
      log.info('Graceful shutdown complete');
    })();
    return this.stopping;
  }
}

export class BackgroundLoop {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  lastRunAt: Date | null = null;

  constructor(
    readonly name: string,
    private readonly intervalMs: number,
    private readonly fn: () => Promise<void>,
    private readonly initialDelayMs: number,
  ) {}

  start(): void {
    this.schedule(this.initialDelayMs);
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.runOnce().finally(() => {
        this.running = null;
        this.schedule(this.intervalMs);
      });
    }, delay);
  }

  private async runOnce(): Promise<void> {
    try {
      await this.fn();
    } catch (e) {
      log.error({ err: e, loop: this.name }, 'Background loop iteration failed');
    } finally {
      this.lastRunAt = new Date();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.running) await this.running;
  }
}
