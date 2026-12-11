import { Writable } from "node:stream";
import {
  ConflictError,
  ForbiddenError,
  RateLimitError,
  ValidationError,
} from "@proffkit/core";
import { type Job, UnrecoverableError } from "bullmq";
import { describe, expect, it } from "vitest";
import type { IdempotencyRedisClient } from "../src/api/middleware/idempotency.js";
import { buildApiServer } from "../src/api.js";
import {
  type CronRedisClient,
  computeNightAuditOperationalDate,
  runSingleInstanceJob,
} from "../src/cron.js";
import { parseEnv } from "../src/env.js";
import { createStandaloneLogger } from "../src/logger.js";
import { IDEMPOTENCY_TTL_SECONDS, redisKeys } from "../src/redis-keys.js";
import {
  classifyWorkerError,
  computeBackoffDelay,
  createJobProcessor,
} from "../src/worker.js";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeBaseEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    APP_ENV: "staging",
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://proffkit:proffkit@127.0.0.1:5432/proffkit",
    REDIS_URL: "redis://127.0.0.1:6379",
    JWT_SECRET: "a".repeat(32),
    ENCRYPTION_MASTER_KEY: "0123456789abcdef".repeat(4),
    CHANNEX_BASE_URL: "https://staging.channex.io",
    CHANNEX_API_KEY: "test_channex_api_key_placeholder",
    PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: VALID_UUID,
    CHANNEX_WEBHOOK_SECRET: "channex_webhook_secret_test_1234",
    ...overrides,
  };
}

class InMemoryRedis implements IdempotencyRedisClient, CronRedisClient {
  readonly store = new Map<string, { value: string; ttl: number }>();

  async set(
    key: string,
    value: string,
    _expiryMode: "EX",
    ttlSeconds: number,
    nx?: "NX",
  ): Promise<"OK" | null> {
    if (nx === "NX" && this.store.has(key)) {
      return null;
    }
    this.store.set(key, { value, ttl: ttlSeconds });
    return "OK";
  }

  async get(key: string): Promise<string | null> {
    return this.store.get(key)?.value ?? null;
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  async eval(
    _script: string,
    _numkeys: number,
    key: string,
    ownerId: string,
  ): Promise<number> {
    const entry = this.store.get(key);
    if (entry?.value === ownerId) {
      this.store.delete(key);
      return 1;
    }
    return 0;
  }
}

describe("redis-keys naming law", () => {
  it("produces canonical namespace:sub:id keys", () => {
    expect(IDEMPOTENCY_TTL_SECONDS).toBe(86_400);
    expect(redisKeys.idempotency("hotel-1", "req-99")).toBe(
      "idem:hotel-1:req-99",
    );
    expect(redisKeys.staffSessionVersion("usr-7")).toBe("staff:sv:usr-7");
    expect(redisKeys.authLockout("owner@hotel.test")).toBe(
      "auth:lockout:owner@hotel.test",
    );
    expect(redisKeys.authOneTimeToken("tok-1")).toBe("auth:ott:tok-1");
    expect(redisKeys.channexCircuitAuthHalted()).toBe(
      "chx:circuit:auth_halted",
    );
    expect(redisKeys.channexCooldownGlobal()).toBe("chx:cooldown:global");
    expect(redisKeys.channexCooldownProperty("avail", "prop-1")).toBe(
      "chx:cooldown:prop:avail:prop-1",
    );
    expect(redisKeys.channexRateProperty("restr", "prop-1")).toBe(
      "chx:rate:restr:prop-1",
    );
    expect(redisKeys.channexRateRoute("avail")).toBe("chx:rate:route:avail");
    expect(redisKeys.channexRateRoute("restr")).toBe("chx:rate:route:restr");
    expect(redisKeys.channexRateGlobalMin()).toBe("chx:rate:global:min");
    expect(redisKeys.channexAriLock("avail", "prop-1")).toBe(
      "chx:lock:ari:avail:prop-1",
    );
    expect(redisKeys.channexAriLock("restr", "prop-1")).toBe(
      "chx:lock:ari:restr:prop-1",
    );
    expect(redisKeys.cronLock("night_audit")).toBe("cron:lock:night_audit");
    expect(redisKeys.cronLock("nightly_full_sync")).toBe(
      "cron:lock:nightly_full_sync",
    );
  });
});

describe("env.ts Boot Guard Matrix", () => {
  it("succeeds on APP_ENV=staging + NODE_ENV=production + https://staging.channex.io", () => {
    const cfg = parseEnv(makeBaseEnv());
    expect(cfg.APP_ENV).toBe("staging");
    expect(cfg.NODE_ENV).toBe("production");
    expect(cfg.channex.hostname).toBe("staging.channex.io");
  });

  it("crashes on invalid secrets, missing keys, non-UUID group ID, and mismatched or spoofed Channex hosts", () => {
    expect(() => parseEnv(makeBaseEnv({ JWT_SECRET: "short" }))).toThrow();
    expect(() =>
      parseEnv(makeBaseEnv({ ENCRYPTION_MASTER_KEY: "not-64-hex" })),
    ).toThrow();
    expect(() =>
      parseEnv(makeBaseEnv({ CHANNEX_WEBHOOK_SECRET: "short" })),
    ).toThrow();
    expect(() =>
      parseEnv(makeBaseEnv({ CHANNEX_API_KEY: undefined })),
    ).toThrow();
    expect(() =>
      parseEnv(makeBaseEnv({ PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: "not-uuid" })),
    ).toThrow();
    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "production",
          CHANNEX_BASE_URL: "https://staging.channex.io",
        }),
      ),
    ).toThrow();
    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "development",
          CHANNEX_BASE_URL: "https://app.channex.io",
        }),
      ),
    ).toThrow();
    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "staging",
          CHANNEX_BASE_URL: "https://staging.channex.io.evil.com",
        }),
      ),
    ).toThrow();
  });
});

describe("logger.ts multi-depth redaction", () => {
  it("scrubs sensitive fields at top-level, 1-level, and 2-level nested objects", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    const logger = createStandaloneLogger({ level: "info", stream });
    logger.info(
      {
        authorization: "Bearer top-secret-0",
        "user-api-key": "key-top-0",
        password: "pw-top-0",
        token: "tok-top-0",
        guest_phone: "+919876543210",
        guest_email: "top@example.com",
        level1: {
          authorization: "Bearer secret-1",
          "user-api-key": "key-1",
          password: "pw-1",
          token: "tok-1",
          guest_phone: "+919876543211",
          guest_email: "l1@example.com",
        },
        level1b: {
          level2: {
            authorization: "Bearer secret-2",
            "user-api-key": "key-2",
            password: "pw-2",
            token: "tok-2",
            guest_phone: "+919876543212",
            guest_email: "l2@example.com",
          },
        },
      },
      "redaction test",
    );

    const output = chunks.join("");
    expect(output).toContain("[Redacted]");
    for (const leaked of [
      "top-secret-0",
      "key-top-0",
      "pw-top-0",
      "tok-top-0",
      "+919876543210",
      "top@example.com",
      "secret-1",
      "key-1",
      "pw-1",
      "tok-1",
      "+919876543211",
      "l1@example.com",
      "secret-2",
      "key-2",
      "pw-2",
      "tok-2",
      "+919876543212",
      "l2@example.com",
    ]) {
      expect(output).not.toContain(leaked);
    }
  });

  it("scrubs Fastify request headers (authorization and user-api-key) in captured HTTP logs", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    const app = buildApiServer({ logLevel: "info", logStream: stream });
    const res = await app.inject({
      method: "GET",
      url: "/health",
      headers: {
        authorization: "Bearer super-secret-jwt-token",
        "user-api-key": "secret-channex-api-header-value",
      },
    });
    expect(res.statusCode).toBe(200);
    await app.close();

    const logText = chunks.join("");
    expect(logText).toContain("[Redacted]");
    expect(logText).not.toContain("super-secret-jwt-token");
    expect(logText).not.toContain("secret-channex-api-header-value");
  });
});

describe("SSE /api/v1/events stream", () => {
  it("streams text/event-stream headers, x-request-id, and : keepalive pings", async () => {
    const app = buildApiServer({
      logLevel: "silent",
      keepaliveIntervalMs: 50,
    });

    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();

    try {
      const response = await fetch(`${address}/api/v1/events`, {
        signal: controller.signal,
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.get("x-accel-buffering")).toBe("no");
      expect(response.headers.get("x-request-id")).toMatch(UUID_REGEX);

      const reader = response.body?.getReader();
      expect(reader).toBeDefined();
      const decoder = new TextDecoder();
      let received = "";

      if (reader !== undefined) {
        while (received.split(": keepalive\n\n").length - 1 < 2) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          received += decoder.decode(chunk.value, { stream: true });
        }
      }

      expect(received).toContain(": keepalive\n\n");
      expect(
        received.split(": keepalive\n\n").length - 1,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      controller.abort();
      await app.close();
    }
  });
});

describe("API error handling, correlation, and idempotency", () => {
  it("returns x-request-id UUID, 422 on malformed JSON, and sanitized 500 without SQL/stack leaks", async () => {
    const app = buildApiServer({
      logLevel: "silent",
      registerExtraRoutes(instance) {
        instance.get("/test/boom", async () => {
          throw new Error("raw postgres constraint t13_bookings_pkey");
        });
      },
    });

    const healthRes = await app.inject({ method: "GET", url: "/health" });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.headers["x-request-id"]).toMatch(UUID_REGEX);

    const malformedRes = await app.inject({
      method: "POST",
      url: "/webhooks/channex",
      headers: { "content-type": "application/json" },
      payload: "{bad-json",
    });
    expect(malformedRes.statusCode).toBe(422);
    expect(malformedRes.headers["x-request-id"]).toMatch(UUID_REGEX);
    expect(malformedRes.json().errors.code).toBe("VALIDATION_ERROR");

    const boomRes = await app.inject({ method: "GET", url: "/test/boom" });
    expect(boomRes.statusCode).toBe(500);
    expect(boomRes.headers["x-request-id"]).toMatch(UUID_REGEX);
    expect(boomRes.body).not.toContain("t13_bookings_pkey");
    expect(boomRes.body).not.toContain("postgres");
    expect(boomRes.json()).toEqual({
      errors: {
        code: "INTERNAL_SERVER_ERROR",
        title: "Internal server error",
      },
    });

    await app.close();
  });

  it("enforces atomic idempotency across concurrent, repeat, and 500-retry POSTs", async () => {
    const redis = new InMemoryRedis();
    let createCount = 0;
    let shouldFail = false;

    const app = buildApiServer({
      redis,
      logLevel: "silent",
      resolveHotelId: () => "hotel-42",
      onScaffoldCreate: async (input) => {
        if (shouldFail) {
          throw new Error("simulated db outage");
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
        createCount += 1;
        return { id: `rec-${createCount}`, reference: input.reference };
      },
    });

    const missingKeyRes = await app.inject({
      method: "POST",
      url: "/api/v1/scaffold/idempotent-command",
      payload: { reference: "R1", amountMinorUnits: "10000" },
    });
    expect(missingKeyRes.statusCode).toBe(422);

    const [first, second] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/scaffold/idempotent-command",
        headers: { "idempotency-key": "idem-race-1" },
        payload: { reference: "R1", amountMinorUnits: "10000" },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/scaffold/idempotent-command",
        headers: { "idempotency-key": "idem-race-1" },
        payload: { reference: "R1", amountMinorUnits: "10000" },
      }),
    ]);

    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses).toEqual([201, 409]);
    expect(createCount).toBe(1);

    const replay = await app.inject({
      method: "POST",
      url: "/api/v1/scaffold/idempotent-command",
      headers: { "idempotency-key": "idem-race-1" },
      payload: { reference: "R1", amountMinorUnits: "10000" },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual({ id: "rec-1", reference: "R1" });
    expect(createCount).toBe(1);

    shouldFail = true;
    const failed = await app.inject({
      method: "POST",
      url: "/api/v1/scaffold/idempotent-command",
      headers: { "idempotency-key": "idem-retry-500" },
      payload: { reference: "R2", amountMinorUnits: "20000" },
    });
    expect(failed.statusCode).toBe(500);
    expect(await redis.get("idem:hotel-42:idem-retry-500")).toBeNull();

    shouldFail = false;
    const retried = await app.inject({
      method: "POST",
      url: "/api/v1/scaffold/idempotent-command",
      headers: { "idempotency-key": "idem-retry-500" },
      payload: { reference: "R2", amountMinorUnits: "20000" },
    });
    expect(retried.statusCode).toBe(201);
    expect(createCount).toBe(2);

    await app.close();
  });
});

describe("worker.ts error routing and backoff", () => {
  it("wraps non-429 4xx AppErrors in BullMQ UnrecoverableError", async () => {
    const processor = createJobProcessor(async () => {
      throw new ValidationError("Bad OTA payload");
    });

    await expect(processor({} as Job)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(classifyWorkerError(new ForbiddenError())).toBeInstanceOf(
      UnrecoverableError,
    );
    expect(classifyWorkerError(new ConflictError())).toBeInstanceOf(
      UnrecoverableError,
    );
  });

  it("keeps 429 and 5xx retryable with appropriate backoff delays", () => {
    const rateErr = new RateLimitError("Channex throttled");
    expect(classifyWorkerError(rateErr)).toBe(rateErr);
    expect(computeBackoffDelay(1, rateErr)).toBe(5_000);
    expect(computeBackoffDelay(2, rateErr)).toBe(10_000);

    const serverErr = new Error("502 Bad Gateway");
    expect(classifyWorkerError(serverErr)).toBe(serverErr);
    expect(computeBackoffDelay(1, serverErr)).toBe(1_000);
    expect(computeBackoffDelay(2, serverErr)).toBe(2_000);
    expect(computeBackoffDelay(3, serverErr)).toBe(4_000);
  });
});

describe("cron.ts single-instance lock & night audit", () => {
  it("prevents concurrent execution and computes 02:00 AM rollover operational date", async () => {
    const redis = new InMemoryRedis();
    await redis.set("cron:lock:night_audit", "other-node", "EX", 60, "NX");

    const skipped = await runSingleInstanceJob({
      redis,
      jobName: "night_audit",
      task: async () => "should-not-run",
    });
    expect(skipped).toEqual({ executed: false, reason: "lock_held" });

    await redis.del("cron:lock:night_audit");
    const ran = await runSingleInstanceJob({
      redis,
      jobName: "night_audit",
      task: async () => "ok",
    });
    expect(ran).toEqual({ executed: true, result: "ok" });

    // 01:30 AM IST Friday (2026-05-01) = 2026-04-30T20:00:00Z -> Thursday 2026-04-30
    expect(
      computeNightAuditOperationalDate("Asia/Kolkata", "2026-04-30T20:00:00Z"),
    ).toBe("2026-04-30");
    // 02:05 AM IST Friday (2026-05-01) = 2026-04-30T20:35:00Z -> Friday 2026-05-01
    expect(
      computeNightAuditOperationalDate("Asia/Kolkata", "2026-04-30T20:35:00Z"),
    ).toBe("2026-05-01");
  });
});
