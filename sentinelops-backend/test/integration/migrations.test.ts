import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { CryptoService } from '../../src/common/crypto.js';
import { FLYWAY_V1_CHECKSUM, migrate } from '../../src/db/migrate.js';
import { NODE_MIGRATIONS, readCatalog, withoutAdditions, type SchemaCatalog } from '../support/catalog.js';
import { ScratchDatabases, sql, testPrisma } from '../support/db.js';

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '..', '..');
const MIGRATIONS = join(ROOT, 'prisma', 'migrations');
const scratch = new ScratchDatabases(inject('adminUrl'));
const javaSchema = JSON.parse(readFileSync(join(ROOT, 'test', 'fixtures', 'java-flyway-schema.json'), 'utf8')) as SchemaCatalog;
const V1_SQL = readFileSync(join(MIGRATIONS, '0_init', 'migration.sql'), 'utf8');
const crypto = new CryptoService('ZGV2LW9ubHktZW5jcnlwdGlvbi1rZXktMzItYnl0ZXM=');

afterAll(() => scratch.dropAll());

/** Recreates what the Java edition left behind: Flyway history + V1 schema + data written by the Java app. */
async function javaFlywayDatabase(opts: { checksum?: number } = {}): Promise<string> {
  const url = await scratch.create('so_java');
  await sql(url, V1_SQL);
  await sql(url, `CREATE TABLE flyway_schema_history (
      installed_rank integer NOT NULL PRIMARY KEY, version varchar(50), description varchar(200) NOT NULL,
      type varchar(20) NOT NULL, script varchar(1000) NOT NULL, checksum integer, installed_by varchar(100) NOT NULL,
      installed_on timestamp NOT NULL DEFAULT now(), execution_time integer NOT NULL, success boolean NOT NULL)`);
  await sql(url, `INSERT INTO flyway_schema_history VALUES (1,'1','core schema','SQL','V1__core_schema.sql',$1,'sentinelops',now(),157,true)`,
    [opts.checksum ?? FLYWAY_V1_CHECKSUM]);
  await sql(url, `
    INSERT INTO users (id, email, password_hash, full_name, email_verified) VALUES
      ('11111111-1111-4111-8111-111111111111', 'owner@example.com', '$2a$12$Fq2t5n0b1b8c2Qv0qv9Gx.4x8yLq7Wq3yQ4mZ8fJ3kQz1n5Jt8sYy', 'Owner', true);
    INSERT INTO organizations (id, name, slug, incident_seq, created_by) VALUES
      ('22222222-2222-4222-8222-222222222222', 'Acme Inc', 'acme', 7, '11111111-1111-4111-8111-111111111111');
    INSERT INTO organization_members (id, organization_id, user_id, role) VALUES
      ('33333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 'ADMIN');`);
  await sql(url, `INSERT INTO monitors (id, organization_id, name, url, auth_type, auth_config_enc, status, next_check_at)
      VALUES ('44444444-4444-4444-8444-444444444444', '22222222-2222-4222-8222-222222222222', 'Checkout', 'https://api.example.com/health',
              'BEARER', $1, 'UP', now())`, [crypto.encrypt('{"token":"s3cr3t"}')]);
  await sql(url, `INSERT INTO monitor_checks (execution_id, monitor_id, organization_id, started_at, completed_at, duration_ms, result, worker_id, region)
      SELECT '44444444-4444-4444-8444-444444444444:' || g, '44444444-4444-4444-8444-444444444444', '22222222-2222-4222-8222-222222222222',
             to_timestamp(g), to_timestamp(g), 100, 'SUCCESS', 'java-worker', 'default' FROM generate_series(1, 500) g`);
  return url;
}

async function rowCounts(url: string): Promise<Record<string, number>> {
  const tables = Object.keys(javaSchema.tables);
  const out: Record<string, number> = {};
  for (const t of tables) out[t] = Number((await sql<{ n: string }>(url, `SELECT count(*) AS n FROM ${t}`))[0]!.n);
  return out;
}

describe('fresh installation', () => {
  it('creates the full schema on an empty database and is idempotent', async () => {
    const url = await scratch.create('so_fresh');
    const first = await migrate({ databaseUrl: url });
    expect(first).toMatchObject({ state: 'empty', baselined: false });
    expect(withoutAdditions(await readCatalog(url))).toEqual(javaSchema);
    const second = await migrate({ databaseUrl: url });
    expect(second).toMatchObject({ state: 'prisma', baselined: false });
    expect(second.output).toContain('No pending migrations to apply');
  });

  it('serialises concurrent migration runs (several containers starting at once)', async () => {
    const url = await scratch.create('so_conc');
    const results = await Promise.all([migrate({ databaseUrl: url }), migrate({ databaseUrl: url }), migrate({ databaseUrl: url })]);
    expect(results.map((r) => r.state).sort()).toEqual(['empty', 'prisma', 'prisma']);
    const rows = await sql(url, 'SELECT migration_name FROM _prisma_migrations');
    expect(rows).toHaveLength(NODE_MIGRATIONS.length);
  });

  it('has no drift between the Prisma schema and the migrated database', async () => {
    const url = await scratch.create('so_drift');
    await migrate({ databaseUrl: url });
    const { stdout } = await run(process.execPath, [join(ROOT, 'node_modules/prisma/build/index.js'), 'migrate', 'diff',
      '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--script'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: url } });
    expect(stdout).toContain('-- This is an empty migration.');
  });
});

describe('adopting a database created by the Java edition', () => {
  it('baselines without executing DDL and preserves every row and encrypted secret', async () => {
    const url = await javaFlywayDatabase();
    const before = await rowCounts(url);
    const catalogBefore = await readCatalog(url);

    const result = await migrate({ databaseUrl: url });
    expect(result).toMatchObject({ state: 'flyway', baselined: true });
    expect(await rowCounts(url)).toEqual(before);
    expect(withoutAdditions(await readCatalog(url))).toEqual(catalogBefore);
    expect(before.monitor_checks).toBe(500);

    const history = await sql<{ migration_name: string; logs: string | null }>(url, 'SELECT migration_name, logs FROM _prisma_migrations');
    expect(history.map((h) => h.migration_name).sort()).toEqual(NODE_MIGRATIONS); // 0_init baselined, later ones applied
    expect((await sql(url, 'SELECT * FROM flyway_schema_history'))).toHaveLength(1); // kept as a historical record

    const db = testPrisma(url);
    try {
      const monitor = await db.monitor.findUniqueOrThrow({ where: { id: '44444444-4444-4444-8444-444444444444' }, include: { organization: true } });
      expect(monitor.organization.incidentSeq).toBe(7n);
      expect(crypto.decrypt(monitor.authConfigEnc)).toBe('{"token":"s3cr3t"}');
      // New writes work on the adopted database.
      await db.monitor.update({ where: { id: monitor.id }, data: { status: 'DOWN' } });
    } finally {
      await db.$disconnect();
    }
    expect((await migrate({ databaseUrl: url })).state).toBe('prisma');
  });

  it('refuses unknown Flyway histories and unmanaged tables instead of guessing', async () => {
    const tampered = await javaFlywayDatabase({ checksum: 12345 });
    await expect(migrate({ databaseUrl: tampered })).rejects.toThrow(/does not match the SentinelOps V1 schema/);
    expect(await sql(tampered, "SELECT to_regclass('_prisma_migrations') AS t")).toEqual([{ t: null }]);

    const unmanaged = await scratch.create('so_unmanaged');
    await sql(unmanaged, 'CREATE TABLE users (id uuid primary key)');
    await expect(migrate({ databaseUrl: unmanaged })).rejects.toThrow(/no migration history/);

    const partial = await javaFlywayDatabase();
    await sql(partial, 'DROP TABLE audit_logs');
    await expect(migrate({ databaseUrl: partial })).rejects.toThrow(/missing tables audit_logs/);
  });
});

describe('failed migrations and recovery', () => {
  /** A throwaway project dir sharing node_modules, with extra migrations appended. */
  function projectWith(extra: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'so-mig-'));
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
    cpSync(join(ROOT, 'prisma.config.ts'), join(dir, 'prisma.config.ts'));
    cpSync(join(ROOT, 'prisma'), join(dir, 'prisma'), { recursive: true });
    for (const [name, body] of Object.entries(extra)) {
      mkdirSync(join(dir, 'prisma', 'migrations', name));
      writeFileSync(join(dir, 'prisma', 'migrations', name, 'migration.sql'), body);
    }
    return dir;
  }
  const prisma = (dir: string, url: string, ...args: string[]) =>
    run(process.execPath, [join(ROOT, 'node_modules/prisma/build/index.js'), ...args], { cwd: dir, env: { ...process.env, DATABASE_URL: url } });

  it('a failing migration leaves no partial changes; it can be marked rolled back, fixed and re-applied', async () => {
    const url = await scratch.create('so_fail');
    const name = '20261218000000_add_monitor_tags';
    const broken = 'BEGIN;\nCREATE TABLE monitor_tags (monitor_id uuid REFERENCES monitors(id), tag varchar(40));\n' +
      'ALTER TABLE monitors ADD COLUMN owner_team varchar(80);\nSELECT 1/0;\nCOMMIT;\n';
    const dir = projectWith({ [name]: broken });
    try {
      await expect(migrate({ databaseUrl: url, projectDir: dir })).rejects.toThrow(/division by zero|transaction is aborted/);
      // Atomic: neither the new table nor the new column exists, the baseline is intact.
      expect(await sql(url, "SELECT to_regclass('monitor_tags') AS t")).toEqual([{ t: null }]);
      expect(await sql(url, "SELECT column_name FROM information_schema.columns WHERE table_name='monitors' AND column_name='owner_team'")).toEqual([]);
      expect(withoutAdditions(await readCatalog(url))).toEqual(javaSchema);
      // Further deploys are blocked until an operator resolves the failure.
      await expect(migrate({ databaseUrl: url, projectDir: dir })).rejects.toThrow(/P3009|failed migrations/);

      await prisma(dir, url, 'migrate', 'resolve', '--rolled-back', name);
      writeFileSync(join(dir, 'prisma', 'migrations', name, 'migration.sql'), broken.replace('SELECT 1/0;\n', ''));
      const ok = await migrate({ databaseUrl: url, projectDir: dir });
      expect(ok.output).toContain(name);
      expect(await sql(url, "SELECT to_regclass('monitor_tags')::text AS t")).toEqual([{ t: 'monitor_tags' }]);
      const hist = await sql<{ migration_name: string; finished: boolean; rolled_back: boolean }>(url,
        'SELECT migration_name, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back FROM _prisma_migrations ORDER BY started_at');
      expect(hist).toEqual([
        ...NODE_MIGRATIONS.map((m) => ({ migration_name: m, finished: true, rolled_back: false })),
        { migration_name: name, finished: false, rolled_back: true },
        { migration_name: name, finished: true, rolled_back: false },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls an applied migration back with a generated down script (prisma migrate diff)', async () => {
    const url = await scratch.create('so_down');
    const dir = projectWith({ '20261218000100_add_column': 'BEGIN;\nALTER TABLE monitors ADD COLUMN owner_team varchar(80);\nCOMMIT;\n' });
    try {
      await migrate({ databaseUrl: url, projectDir: dir });
      expect(await readCatalog(url)).not.toEqual(javaSchema);
      // Down script: from the live database back to the committed schema.prisma (which lacks the column).
      const { stdout: down } = await prisma(dir, url, 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--script');
      expect(down).toContain('DROP COLUMN "owner_team"');
      writeFileSync(join(dir, 'down.sql'), down);
      await prisma(dir, url, 'db', 'execute', '--file', 'down.sql');
      expect(withoutAdditions(await readCatalog(url))).toEqual(javaSchema);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('every migration file is wrapped in an explicit transaction', () => {
  const dirs = readdirSync(MIGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory());
  expect(dirs.length).toBeGreaterThan(0);
  for (const d of dirs) {
    const body = readFileSync(join(MIGRATIONS, d.name, 'migration.sql'), 'utf8')
      .split('\n').filter((l) => l.trim() && !l.trim().startsWith('--')).join('\n').trim();
    expect(body.startsWith('BEGIN;'), d.name).toBe(true);
    expect(body.endsWith('COMMIT;'), d.name).toBe(true);
  }
});
