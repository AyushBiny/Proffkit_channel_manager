/**
 * Canonical Drizzle Kit configuration stub for Phase 2 (`@proffkit/db`).
 *
 * SQL migrations live strictly at `packages/db/migrations/` (outside `src/`)
 * so `tsc` never tries to process or copy `.sql` files into `dist/`.
 */
export const DRIZZLE_MIGRATIONS_OUT = "./migrations" as const;

export default {
  dialect: "postgresql",
  out: DRIZZLE_MIGRATIONS_OUT,
  schema: "./src/schema/index.ts",
} as const;
