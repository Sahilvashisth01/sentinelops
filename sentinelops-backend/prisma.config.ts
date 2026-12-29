import { defineConfig } from 'prisma/config';

// The CLI reads the same DATABASE_URL as the application (see src/config/env.ts for the default).
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env.DATABASE_URL ?? 'postgresql://sentinelops:sentinelops@localhost:5432/sentinelops',
    // Only needed for `prisma migrate dev` / diffing a migrations directory.
    ...(process.env.SHADOW_DATABASE_URL ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL } : {}),
  },
});
