import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../src/db/migrate.js';

/**
 * Provides PostgreSQL and Redis for integration tests.
 *  - Default: throwaway Testcontainers (postgres:16-alpine, redis:7-alpine).
 *  - If SENTINELOPS_TEST_DATABASE_URL is set: that server is used instead (the database named in the URL is
 *    dropped and recreated), with Redis at SENTINELOPS_TEST_REDIS (host:port, default localhost:6379, DB 7).
 * The schema is created with the real migration runner before any test runs.
 */
declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    /** URL of a maintenance database on the same server, for tests that create scratch databases. */
    adminUrl: string;
    redis: { host: string; port: number; db: number };
  }
}

function withDatabase(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

async function recreateDatabase(url: string): Promise<void> {
  const name = new URL(url).pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unsafe test database name: ${name}`);
  const admin = new pg.Client({ connectionString: withDatabase(url, 'postgres') });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
}

export default async function setup(project: TestProject) {
  const localDb = process.env.SENTINELOPS_TEST_DATABASE_URL;
  let teardown: (() => Promise<void>) | undefined;
  let databaseUrl: string;
  if (localDb) {
    const [host, port] = (process.env.SENTINELOPS_TEST_REDIS ?? 'localhost:6379').split(':');
    await recreateDatabase(localDb);
    databaseUrl = localDb;
    project.provide('redis', { host: host ?? 'localhost', port: Number(port ?? 6379), db: 7 });
  } else {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    const { RedisContainer } = await import('@testcontainers/redis');
    const [pgc, redis] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').withDatabase('sentinelops').withUsername('sentinelops').withPassword('sentinelops').start(),
      new RedisContainer('redis:7-alpine').start(),
    ]);
    databaseUrl = pgc.getConnectionUri();
    project.provide('redis', { host: redis.getHost(), port: redis.getMappedPort(6379), db: 0 });
    teardown = async () => {
      await Promise.all([pgc.stop(), redis.stop()]);
    };
  }
  await migrate({ databaseUrl });
  project.provide('databaseUrl', databaseUrl);
  project.provide('adminUrl', withDatabase(databaseUrl, 'postgres'));
  return teardown;
}
