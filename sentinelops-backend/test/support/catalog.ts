import pg from 'pg';

/**
 * Structural fingerprint of the public schema from the PostgreSQL catalogs: every table, column (type, length,
 * precision, nullability, default), constraint (definition as PostgreSQL renders it) and index (full CREATE
 * INDEX definition, including partial WHERE clauses and expressions). Migration bookkeeping tables are excluded.
 */
export interface SchemaCatalog {
  tables: Record<string, {
    columns: Record<string, string>;
    constraints: Record<string, string>;
    indexes: Record<string, string>;
  }>;
  sequences: string[];
}

const IGNORED = new Set(['_prisma_migrations', 'flyway_schema_history']);

export async function readCatalog(databaseUrl: string): Promise<SchemaCatalog> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const cols = await client.query(`
      SELECT table_name, column_name, data_type, character_maximum_length, numeric_precision, numeric_scale,
             is_nullable, column_default
        FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`);
    const cons = await client.query(`
      SELECT rel.relname AS table_name, c.conname, pg_get_constraintdef(c.oid, true) AS def
        FROM pg_constraint c JOIN pg_class rel ON rel.oid = c.conrelid JOIN pg_namespace n ON n.oid = rel.relnamespace
       WHERE n.nspname = 'public' ORDER BY 1, 2`);
    const idx = await client.query(`
      SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`);
    const seqs = await client.query(`
      SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public' ORDER BY 1`);

    const tables: SchemaCatalog['tables'] = {};
    const t = (name: string) => (tables[name] ??= { columns: {}, constraints: {}, indexes: {} });
    for (const r of cols.rows) {
      if (IGNORED.has(r.table_name)) continue;
      const type = r.character_maximum_length ? `${r.data_type}(${r.character_maximum_length})`
        : r.data_type === 'numeric' ? `numeric(${r.numeric_precision},${r.numeric_scale})` : r.data_type;
      t(r.table_name).columns[r.column_name] =
        `${type} ${r.is_nullable === 'YES' ? 'NULL' : 'NOT NULL'}${r.column_default ? ` DEFAULT ${r.column_default}` : ''}`;
    }
    for (const r of cons.rows) if (!IGNORED.has(r.table_name)) t(r.table_name).constraints[r.conname] = r.def;
    for (const r of idx.rows) if (!IGNORED.has(r.tablename)) t(r.tablename).indexes[r.indexname] = r.indexdef;
    return { tables, sequences: seqs.rows.map((r) => r.sequence_name) };
  } finally {
    await client.end();
  }
}

/** Deliberate, additive differences from the Java schema (later Prisma migrations); everything else is identical. */
export const NODE_ADDITIONS: Record<string, string[]> = { notification_events: ['ix_notification_claim'] };
export const NODE_MIGRATIONS = ['0_init', '1_notification_claim_index'];

/** The catalog without the Node-only additions, for comparison with the Java snapshot. */
export function withoutAdditions(c: SchemaCatalog): SchemaCatalog {
  const tables = Object.fromEntries(
    Object.entries(c.tables).map(([name, t]) => [
      name,
      { ...t, indexes: Object.fromEntries(Object.entries(t.indexes).filter(([ix]) => !(NODE_ADDITIONS[name] ?? []).includes(ix))) },
    ]),
  );
  return { ...c, tables } as SchemaCatalog;
}
