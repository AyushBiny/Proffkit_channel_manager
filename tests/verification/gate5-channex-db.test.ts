import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ChannexSafeTitleSchema,
  createChannexConfig,
  createChannexHttpClient,
} from "../../packages/channex-client/dist/index.js";
import {
  createDbPool,
  type Pool,
  type PoolClient,
  withTransaction,
} from "../../packages/db/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const DATABASE_URL =
  "postgresql://proffkit:proffkit_dev_password@127.0.0.1:5432/proffkit";

function isTcpPortOpen(
  host: string,
  port: number,
  timeoutMs = 1000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (open: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

describe("Gate 5: Channex Bridge & Lightweight DB Readiness", () => {
  it("ChannexSafeTitleSchema strips <script>, {{...}}, --, and ; cleanly", () => {
    const dirty =
      "Deluxe <script>alert('xss')</script> {{tenant.secret}} Room -- DROP TABLE; <script>Suite";
    const cleaned = ChannexSafeTitleSchema.parse(dirty);

    expect(cleaned).not.toContain("<script");
    expect(cleaned).not.toContain("</script>");
    expect(cleaned).not.toContain("{{");
    expect(cleaned).not.toContain("}}");
    expect(cleaned).not.toContain("--");
    expect(cleaned).not.toContain(";");
    expect(cleaned).toBe("Deluxe Room DROP TABLE Suite");
  });

  it("createChannexHttpClient injects user-api-key and Content-Type: application/json against mocked fetch", async () => {
    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "mock_staging_key_123",
      defaultGroupId: VALID_UUID,
    });

    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ data: { id: "prop-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = createChannexHttpClient(config, mockFetch);
    const res = await client.post<{ data: { id: string } }>(
      "/api/v1/properties",
      { title: "Grand Proffkit" },
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.data.data.id).toBe("prop-1");

    expect(calls).toHaveLength(1);
    const firstCall = calls[0];
    expect(firstCall).toBeDefined();
    expect(firstCall?.url).toBe("https://staging.channex.io/api/v1/properties");
    const headers = firstCall?.init?.headers as Record<string, string>;
    expect(headers["user-api-key"]).toBe("mock_staging_key_123");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(firstCall?.init?.method).toBe("POST");
    expect(firstCall?.init?.body).toBe(
      JSON.stringify({ title: "Grand Proffkit" }),
    );
  });

  it("@proffkit/db stays lightweight with zero t01-t18 migrations", () => {
    const migrationsDir = path.join(REPO_ROOT, "packages", "db", "migrations");
    expect(fs.existsSync(migrationsDir)).toBe(true);
    const entries = fs
      .readdirSync(migrationsDir)
      .filter((entry) => entry !== ".gitkeep");
    expect(entries).toEqual([]);
  });

  it("withTransaction() issues BEGIN, ROLLBACK on Query 2 failure (0 orphan rows), and releases client", async () => {
    const committedRows: Array<{ id: string; label: string }> = [];
    let stagedRows: Array<{ id: string; label: string }> = [];
    const statements: string[] = [];
    let releaseCount = 0;

    const fakeClient = {
      async query(text: string, values?: unknown[]) {
        statements.push(text);
        if (text === "BEGIN") {
          stagedRows = [...committedRows];
          return { rows: [], rowCount: 0 };
        }
        if (text === "COMMIT") {
          committedRows.length = 0;
          committedRows.push(...stagedRows);
          return { rows: [], rowCount: 0 };
        }
        if (text === "ROLLBACK") {
          stagedRows = [...committedRows];
          return { rows: [], rowCount: 0 };
        }
        if (text.startsWith("INSERT")) {
          const id = values?.[0];
          const label = values?.[1];
          if (typeof label !== "string") {
            throw new Error("null value in column label violates not-null");
          }
          stagedRows.push({ id: String(id), label });
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {
        releaseCount += 1;
      },
    } as unknown as PoolClient;

    const fakePool = {
      async connect() {
        return fakeClient;
      },
    } as unknown as Pool;

    await expect(
      withTransaction(fakePool, async (_tx, client) => {
        await client.query("INSERT INTO tmp VALUES ($1, $2)", [
          "row-1",
          "should-rollback",
        ]);
        await client.query("INSERT INTO tmp VALUES ($1, $2)", ["row-2", null]);
      }),
    ).rejects.toThrow(/violates not-null/i);

    expect(statements).toEqual([
      "BEGIN",
      "INSERT INTO tmp VALUES ($1, $2)",
      "INSERT INTO tmp VALUES ($1, $2)",
      "ROLLBACK",
    ]);
    expect(committedRows).toHaveLength(0);
    expect(releaseCount).toBe(1);

    await withTransaction(fakePool, async (_tx, client) => {
      await client.query("INSERT INTO tmp VALUES ($1, $2)", [
        "row-ok",
        "committed",
      ]);
    });
    expect(committedRows).toEqual([{ id: "row-ok", label: "committed" }]);
    expect(releaseCount).toBe(2);
  });

  it("withTransaction() rolls back Query 1 when Query 2 fails (0 orphan rows) against live Docker PostgreSQL (127.0.0.1:5432)", async (ctx) => {
    const pgReachable = await isTcpPortOpen("127.0.0.1", 5432);
    if (!pgReachable) {
      ctx.skip();
      return;
    }

    const pool = createDbPool(DATABASE_URL, {
      connectionTimeoutMillis: 5000,
    });
    const tableName = `proffkit_tx_verify_${crypto.randomBytes(4).toString("hex")}`;

    try {
      await pool.query(
        `CREATE TABLE ${tableName} (id TEXT PRIMARY KEY, label TEXT NOT NULL)`,
      );

      let txError: unknown;
      try {
        await withTransaction(pool, async (_tx, client) => {
          await client.query(
            `INSERT INTO ${tableName} (id, label) VALUES ($1, $2)`,
            ["row-1", "should-rollback"],
          );
          await client.query(
            `INSERT INTO ${tableName} (id, label) VALUES ($1, $2)`,
            ["row-2", null],
          );
        });
      } catch (err) {
        txError = err;
      }

      expect(txError).toBeDefined();

      const countAfterRollback = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ${tableName}`,
      );
      expect(countAfterRollback.rows[0]?.cnt).toBe("0");

      await withTransaction(pool, async (_tx, client) => {
        await client.query(
          `INSERT INTO ${tableName} (id, label) VALUES ($1, $2)`,
          ["row-ok", "committed"],
        );
      });

      const countAfterCommit = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ${tableName}`,
      );
      expect(countAfterCommit.rows[0]?.cnt).toBe("1");
    } finally {
      try {
        await pool.query(`DROP TABLE IF EXISTS ${tableName}`);
      } catch (dropErr) {
        void dropErr;
      }
      await pool.end();
    }
  });
});
