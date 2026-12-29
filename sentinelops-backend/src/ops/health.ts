export type HealthStatus = 'UP' | 'DOWN';

export interface ComponentHealth {
  status: HealthStatus;
  details?: Record<string, unknown>;
}

export type HealthIndicator = () => Promise<ComponentHealth>;

const TIMEOUT_MS = 3000;

/**
 * Aggregates named health indicators (db, redis, workers, ...). Modules register their own indicators,
 * mirroring Spring Boot Actuator's HealthIndicator beans.
 */
export class HealthRegistry {
  private readonly indicators = new Map<string, HealthIndicator>();

  register(name: string, indicator: HealthIndicator): void {
    this.indicators.set(name, indicator);
  }

  async check(only?: readonly string[]): Promise<{ status: HealthStatus; components: Record<string, ComponentHealth> }> {
    const entries = [...this.indicators.entries()].filter(([name]) => !only || only.includes(name));
    const results = await Promise.all(
      entries.map(async ([name, indicator]) => [name, await runWithTimeout(indicator)] as const),
    );
    const components = Object.fromEntries(results);
    const status: HealthStatus = results.every(([, r]) => r.status === 'UP') ? 'UP' : 'DOWN';
    return { status, components };
  }
}

async function runWithTimeout(indicator: HealthIndicator): Promise<ComponentHealth> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      indicator(),
      new Promise<ComponentHealth>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'DOWN', details: { error: 'health check timed out' } }), TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    // Keep only the most specific line of driver errors (Prisma wraps them in multi-line messages).
    const lines = String((e as Error).message ?? e).split('\n').map((l) => l.trim()).filter(Boolean);
    return { status: 'DOWN', details: { error: lines[lines.length - 1] ?? 'unavailable' } };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
