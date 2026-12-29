import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';

export type Db = PrismaClient;
/** Either the root client or an interactive transaction client. */
export type Tx = Prisma.TransactionClient;
export { Prisma };

/** One PrismaClient over one pg pool per process; the pool is returned too so its usage can be exported as metrics. */
export function createPrismaWithPool(url: string, poolSize: number): { prisma: PrismaClient; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: url, max: poolSize, connectionTimeoutMillis: 5000 });
  // An idle client losing its connection (database restart) must not crash the process; the pool replaces it.
  pool.on('error', () => undefined);
  const adapter = new PrismaPg(pool);
  return { prisma: new PrismaClient({ adapter, transactionOptions: { maxWait: 5000, timeout: 15000 } }), pool };
}

export function createPrisma(url: string, poolSize: number): PrismaClient {
  return createPrismaWithPool(url, poolSize).prisma;
}
