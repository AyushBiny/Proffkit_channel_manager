import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient, type PoolConfig } from "pg";

export type { NodePgDatabase, Pool, PoolClient, PoolConfig };
export { sql };

export type ProffkitDb = NodePgDatabase<Record<string, never>>;

/**
 * Creates a node-postgres connection pool bound to the provided DATABASE_URL.
 * Intentionally lightweight: zero t01-t18 schemas or migrations live here yet.
 */
export function createDbPool(
  databaseUrl: string,
  options: Omit<PoolConfig, "connectionString"> = {},
): Pool {
  const trimmedUrl = databaseUrl.trim();
  if (trimmedUrl.length === 0) {
    throw new Error(
      "DATABASE_URL must be a non-empty PostgreSQL connection string",
    );
  }

  return new Pool({
    ...options,
    connectionString: trimmedUrl,
  });
}

/**
 * Wraps a node-postgres Pool in a Drizzle ORM instance.
 */
export function createDb(pool: Pool): ProffkitDb {
  return drizzle(pool);
}

/**
 * Runs a callback inside an explicit PostgreSQL transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * Both the transactional Drizzle instance (`tx`) and raw `PoolClient` (`client`) share the
 * exact same checked-out connection so any error cleanly rolls back all prior statements.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (tx: ProffkitDb, client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tx = drizzle(client);
    const result = await fn(tx, client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      throw new Error(
        `Transaction failed and ROLLBACK errored: ${
          rollbackErr instanceof Error
            ? rollbackErr.message
            : String(rollbackErr)
        }`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    client.release();
  }
}
