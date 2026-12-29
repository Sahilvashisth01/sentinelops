import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPrisma, type Db } from '../../src/config/prisma.js';
import { CORE_TABLES } from '../../src/db/migrate.js';

export function testPrisma(url: string): Db {
  return createPrisma(url, 10);
}

/** Removes all rows (keeps schema) so each test starts from a clean, known state. */
export async function resetData(db: Db): Promise<void> {
  await db.$executeRawUnsafe(`TRUNCATE ${CORE_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

/** Creates and drops scratch databases on the test server (migration tests). */
export class ScratchDatabases {
  private readonly created: string[] = [];
  constructor(private readonly adminUrl: string) {}

  async create(prefix: string): Promise<string> {
    const name = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await this.exec(`CREATE DATABASE ${name}`);
    this.created.push(name);
    const u = new URL(this.adminUrl);
    u.pathname = `/${name}`;
    return u.toString();
  }

  async dropAll(): Promise<void> {
    for (const name of this.created.splice(0)) await this.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  }

  private async exec(sql: string) {
    const c = new pg.Client({ connectionString: this.adminUrl });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  }
}

export async function sql<T extends pg.QueryResultRow = pg.QueryResultRow>(url: string, text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** Minimal valid graph: user -> organization (+membership) -> monitor. */
export async function seed(db: Db, opts: { email?: string; slug?: string } = {}) {
  const user = await db.user.create({
    data: { email: opts.email ?? `user-${randomUUID()}@example.com`, passwordHash: '$2a$12$abcdefghijklmnopqrstuv', fullName: 'Test User' },
  });
  const org = await db.organization.create({
    data: { name: 'Acme', slug: opts.slug ?? `acme-${randomUUID().slice(0, 8)}`, createdBy: user.id },
  });
  await db.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const monitor = await db.monitor.create({
    data: { organizationId: org.id, name: `API ${randomUUID().slice(0, 6)}`, url: 'https://example.com/health', createdBy: user.id },
  });
  return { user, org, monitor };
}

export async function createIncident(db: Db, orgId: string, monitorId: string, status = 'OPEN', number?: bigint) {
  const now = new Date();
  return db.incident.create({
    data: {
      organizationId: orgId,
      monitorId,
      number: number ?? BigInt(Math.floor(Math.random() * 1e12)),
      title: 'API down',
      severity: 'MAJOR',
      status,
      firstFailureAt: now,
      firstDetectedAt: now,
      lastDetectedAt: now,
    },
  });
}
