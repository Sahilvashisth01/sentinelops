import { describe, expect, it } from 'vitest';
import { Lifecycle } from '../../src/common/lifecycle.js';
import { HealthRegistry } from '../../src/ops/health.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Lifecycle background loops', () => {
  it('never overlaps iterations (fixed delay) and survives failures', async () => {
    const lc = new Lifecycle();
    let concurrent = 0;
    let maxConcurrent = 0;
    let runs = 0;
    lc.loop('test', 5, async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      runs++;
      await sleep(20);
      concurrent--;
      if (runs === 2) throw new Error('transient');
    }, 0);
    await sleep(150);
    await lc.shutdown(1000);
    expect(maxConcurrent).toBe(1);
    expect(runs).toBeGreaterThan(3);
  });

  it('waits for the in-flight iteration on shutdown and schedules nothing afterwards', async () => {
    const lc = new Lifecycle();
    let finished = false;
    let starts = 0;
    lc.loop('slow', 1, async () => {
      starts++;
      await sleep(60);
      finished = true;
    }, 0);
    await sleep(10);
    await lc.shutdown(1000);
    expect(finished).toBe(true);
    const after = starts;
    await sleep(30);
    expect(starts).toBe(after);
    expect(lc.isStopping).toBe(true);
  });

  it('runs stop hooks in reverse order and tolerates failing hooks', async () => {
    const lc = new Lifecycle();
    const order: string[] = [];
    lc.onStop('prisma', () => void order.push('prisma'));
    lc.onStop('redis', () => {
      order.push('redis');
      throw new Error('already closed');
    });
    lc.onStop('http', async () => {
      await sleep(5);
      order.push('http');
    });
    await lc.shutdown(1000);
    await lc.shutdown(1000); // idempotent
    expect(order).toEqual(['http', 'redis', 'prisma']);
  });

  it('bounds shutdown by the timeout', async () => {
    const lc = new Lifecycle();
    lc.onStop('stuck', () => new Promise(() => {}));
    const t = Date.now();
    await lc.shutdown(50);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe('HealthRegistry', () => {
  it('marks hanging indicators DOWN after the timeout', async () => {
    const h = new HealthRegistry();
    h.register('hang', () => new Promise(() => {}));
    h.register('ok', async () => ({ status: 'UP' }));
    const t = Date.now();
    const r = await h.check();
    expect(Date.now() - t).toBeLessThan(4000);
    expect(r.status).toBe('DOWN');
    expect(r.components.hang?.details?.error).toBe('health check timed out');
    expect(r.components.ok?.status).toBe('UP');
    expect((await h.check(['ok'])).status).toBe('UP');
  });
});
