import { readFileSync } from 'node:fs';
import pg from 'pg';
import { describe, expect, inject, it } from 'vitest';
import { NODE_ADDITIONS, NODE_MIGRATIONS, readCatalog, withoutAdditions, type SchemaCatalog } from '../support/catalog.js';
import { sql } from '../support/db.js';

const databaseUrl = inject('databaseUrl');
// Catalog captured from the database the Java/Spring Boot edition created with Flyway (V1__core_schema.sql).
const javaSchema = JSON.parse(readFileSync(new URL('../fixtures/java-flyway-schema.json', import.meta.url), 'utf8')) as SchemaCatalog;

describe('schema parity with the Java (Flyway) database', () => {
  it('produces exactly the same tables, columns, constraints, indexes and sequences (plus the listed additions)', async () => {
    const full = await readCatalog(databaseUrl);
    for (const [table, ixs] of Object.entries(NODE_ADDITIONS)) for (const ix of ixs) expect(Object.keys(full.tables[table]!.indexes)).toContain(ix);
    const migrated = withoutAdditions(full);
    expect(Object.keys(migrated.tables).sort()).toEqual(Object.keys(javaSchema.tables).sort());
    for (const [table, def] of Object.entries(javaSchema.tables)) {
      expect.soft(migrated.tables[table]?.columns, `${table} columns`).toEqual(def.columns);
      expect.soft(migrated.tables[table]?.constraints, `${table} constraints`).toEqual(def.constraints);
      expect.soft(migrated.tables[table]?.indexes, `${table} indexes`).toEqual(def.indexes);
    }
    expect(migrated.sequences).toEqual(javaSchema.sequences);
  });

  it('has the expected inventory (22 tables, 289 columns, 120 constraints, 63 indexes)', () => {
    const t = Object.values(javaSchema.tables);
    expect(t).toHaveLength(22);
    expect(t.reduce((n, x) => n + Object.keys(x.columns).length, 0)).toBe(289);
    expect(t.reduce((n, x) => n + Object.keys(x.constraints).length, 0)).toBe(120);
    expect(t.reduce((n, x) => n + Object.keys(x.indexes).length, 0)).toBe(63);
  });

  it('keeps the features Prisma cannot model (partial, expression and check constraints)', async () => {
    const idx = await sql<{ indexname: string; indexdef: string }>(databaseUrl,
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1)`,
      [['ux_users_email', 'ux_incidents_active_monitor', 'ux_recovery_active_incident', 'ix_monitors_due', 'ix_notification_due', 'ix_recovery_due', 'ix_invitations_email']]);
    const byName = Object.fromEntries(idx.map((r) => [r.indexname, r.indexdef]));
    expect(byName.ux_users_email).toContain('UNIQUE INDEX ux_users_email ON public.users USING btree (lower((email)::text))');
    expect(byName.ux_incidents_active_monitor).toMatch(/UNIQUE INDEX .* \(monitor_id\) WHERE .*OPEN.*ACKNOWLEDGED.*INVESTIGATING/);
    expect(byName.ux_recovery_active_incident).toMatch(/UNIQUE INDEX .* \(incident_id\) WHERE .*PENDING_APPROVAL.*SCHEDULED.*RUNNING/);
    expect(byName.ix_monitors_due).toContain('WHERE (active = true)');
    expect(Object.keys(byName)).toHaveLength(7);
    const checks = await sql<{ n: string }>(databaseUrl,
      `SELECT count(*) AS n FROM pg_constraint c JOIN pg_namespace ns ON ns.oid = c.connamespace WHERE ns.nspname='public' AND c.contype='c'`);
    expect(Number(checks[0]!.n)).toBe(40);
  });

  it('records the baseline and later migrations in _prisma_migrations', async () => {
    const rows = await sql<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>(databaseUrl,
      'SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name');
    expect(rows.map((r) => r.migration_name)).toEqual(NODE_MIGRATIONS);
    for (const r of rows) {
      expect(r.finished_at).not.toBeNull();
      expect(r.rolled_back_at).toBeNull();
    }
  });

  it('serves the alert dispatcher claim query from an index (no sequential scan of notification_events)', async () => {
    const c = new pg.Client({ connectionString: databaseUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL enable_seqscan = off');
      const plan = await c.query<{ 'QUERY PLAN': string }>(`
        EXPLAIN SELECT id FROM notification_events WHERE status IN ('PENDING','FAILED','SENDING') AND next_attempt_at IS NOT NULL
          AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 50`);
      expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('ix_notification_claim');
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });
});
