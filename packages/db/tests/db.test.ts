import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createDbPool, withTransaction } from "../src/index.js";

describe("@proffkit/db transaction wrapper", () => {
  it("rejects empty database URLs", () => {
    expect(() => createDbPool("   ")).toThrow();
  });

  it("commits on success and always releases client", async () => {
    const queries: string[] = [];
    const release = vi.fn();
    const fakeClient = {
      query: vi.fn(async (text: string) => {
        queries.push(text);
        return { rows: [] };
      }),
      release,
    } as unknown as PoolClient;

    const fakePool = {
      connect: vi.fn(async () => fakeClient),
    } as unknown as Pool;

    const result = await withTransaction(fakePool, async (_tx, client) => {
      await client.query("INSERT INTO demo VALUES (1)");
      return "ok";
    });

    expect(result).toBe("ok");
    expect(queries).toEqual(["BEGIN", "INSERT INTO demo VALUES (1)", "COMMIT"]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("rolls back on error and releases client", async () => {
    const queries: string[] = [];
    const release = vi.fn();
    const fakeClient = {
      query: vi.fn(async (text: string) => {
        queries.push(text);
        if (text.includes("FAIL")) {
          throw new Error("constraint violation");
        }
        return { rows: [] };
      }),
      release,
    } as unknown as PoolClient;

    const fakePool = {
      connect: vi.fn(async () => fakeClient),
    } as unknown as Pool;

    await expect(
      withTransaction(fakePool, async (_tx, client) => {
        await client.query("INSERT INTO demo VALUES (1)");
        await client.query("INSERT INTO demo FAIL");
      }),
    ).rejects.toThrow("constraint violation");

    expect(queries).toEqual([
      "BEGIN",
      "INSERT INTO demo VALUES (1)",
      "INSERT INTO demo FAIL",
      "ROLLBACK",
    ]);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
