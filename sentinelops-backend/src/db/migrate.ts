import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';

const run = promisify(execFile);

/** Flyway checksum of the former V1__core_schema.sql (identical to prisma/migrations/0_init/migration.sql). */
export const FLYWAY_V1_CHECKSUM = 2022027400;
export const BASELINE_MIGRATION = '0_init';
export const CORE_TABLES = [
  'users', 'organizations', 'organization_members', 'organization_invitations', 'refresh_tokens', 'api_keys',
  'recovery_policies', 'monitors', 'monitor_checks', 'monitor_check_rollups', 'maintenance_windows', 'incidents',
  'incident_events', 'recovery_executions', 'recovery_steps', 'notification_channels', 'notification_events',
  'in_app_notifications', 'status_pages', 'status_page_monitors', 'status_page_announcements', 'audit_logs',
] as const;

/** Arbitrary constant key for pg_advisory_lock so concurrently starting containers migrate one at a time. */
const ADVISORY_LOCK_KEY = 727_001_337;

export type MigrationOutcome = {
  /** What was found before migrating. */
  state: 'empty' | 'prisma' | 'flyway';
  /** True when a Java/Flyway database was adopted by marking 0_init as applied (no DDL executed). */
  baselined: boolean;
  output: string;
};

export interface MigrateOptions {
  databaseUrl: string;
  /** Directory containing prisma.config.ts (defaults to the package root). */
  projectDir?: string;
  log?: (msg: string) => void;
}

function packageRoot(): string {
  // src/db/migrate.ts -> ../..   |   dist/db/migrate.js -> ../..
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

async function prismaCli(args: string[], opts: Required<Pick<MigrateOptions, 'databaseUrl' | 'projectDir'>>): Promise<string> {
  const bin = join(opts.projectDir, 'node_modules', 'prisma', 'build', 'index.js');
  if (!existsSync(bin)) throw new Error(`Prisma CLI not found at ${bin}`);
  try {
    const { stdout, stderr } = await run(process.execPath, [bin, ...args], {
      cwd: opts.projectDir,
      env: { ...process.env, DATABASE_URL: opts.databaseUrl, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
      maxBuffer: 10 * 1024 * 1024,
    });
    return `${stdout}${stderr}`;
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    throw new Error(`prisma ${args.join(' ')} failed:\n${err.stdout ?? ''}${err.stderr ?? err.message}`);
  }
}

async function tableExists(client: pg.Client, name: string): Promise<boolean> {
  const r = await client.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${name}`]);
  return Boolean(r.rows[0]?.ok);
}

/**
 * Brings a database to the latest schema:
 *  - empty database           -> `prisma migrate deploy` creates everything from 0_init
 *  - already Prisma-managed   -> applies pending migrations only
 *  - created by the Java edition (Flyway V1, no _prisma_migrations) -> verifies the Flyway history and all
 *    core tables, marks 0_init as applied without executing it (data is untouched), then deploys any later
 *    migrations. flyway_schema_history is left in place as a historical record.
 * Anything else (unknown tables, other Flyway versions, checksum mismatch) is refused rather than guessed.
 */
export async function migrate(options: MigrateOptions): Promise<MigrationOutcome> {
  const projectDir = options.projectDir ?? packageRoot();
  const log = options.log ?? (() => {});
  const client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    let state: MigrationOutcome['state'] = 'empty';
    let baselined = false;
    let output = '';

    if (await tableExists(client, '_prisma_migrations')) {
      state = 'prisma';
    } else if (await tableExists(client, 'flyway_schema_history')) {
      state = 'flyway';
      const history = await client.query<{ version: string | null; checksum: number | null; success: boolean }>(
        'SELECT version, checksum, success FROM flyway_schema_history ORDER BY installed_rank',
      );
      const versioned = history.rows.filter((r) => r.version !== null);
      const ok = versioned.length === 1 && versioned[0]!.version === '1' && versioned[0]!.success
        && versioned[0]!.checksum === FLYWAY_V1_CHECKSUM;
      if (!ok) {
        throw new Error(
          `Refusing to adopt database: flyway_schema_history does not match the SentinelOps V1 schema ` +
            `(found ${JSON.stringify(versioned)})`,
        );
      }
      const missing: string[] = [];
      for (const t of CORE_TABLES) if (!(await tableExists(client, t))) missing.push(t);
      if (missing.length) throw new Error(`Refusing to adopt database: missing tables ${missing.join(', ')}`);
      log('Adopting database created by the Java edition: marking 0_init as applied (no DDL executed)');
      output += await prismaCli(['migrate', 'resolve', '--applied', BASELINE_MIGRATION], { databaseUrl: options.databaseUrl, projectDir });
      baselined = true;
    } else {
      const present: string[] = [];
      for (const t of CORE_TABLES) if (await tableExists(client, t)) present.push(t);
      if (present.length) {
        throw new Error(`Refusing to migrate: tables ${present.join(', ')} exist but no migration history was found`);
      }
    }

    output += await prismaCli(['migrate', 'deploy'], { databaseUrl: options.databaseUrl, projectDir });
    log(output.trim());
    return { state, baselined, output };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => {});
    await client.end();
  }
}

// CLI: `node dist/db/migrate.js` (or `npm run db:migrate`) - used by the container entrypoint.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL ?? 'postgresql://sentinelops:sentinelops@localhost:5432/sentinelops';
  migrate({ databaseUrl: url, log: (m) => console.log(m) })
    .then((r) => {
      console.log(JSON.stringify({ msg: 'Database migrated', state: r.state, baselined: r.baselined }));
    })
    .catch((e: Error) => {
      console.error(e.message);
      process.exit(1);
    });
}
