import { createRequire } from "node:module";
import path from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { IdempotencyRedisClient } from "../../apps/cloud-worker/dist/api/middleware/idempotency.js";
import { buildApiServer } from "../../apps/cloud-worker/dist/api.js";
import { createStandaloneLogger } from "../../apps/cloud-worker/dist/logger.js";
import {
  classifyWorkerError,
  computeBackoffDelay,
  createJobProcessor,
} from "../../apps/cloud-worker/dist/worker.js";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
} from "../../packages/core/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const workerRequire = createRequire(
  path.join(REPO_ROOT, "apps", "cloud-worker", "package.json"),
);
const { UnrecoverableError } = workerRequire("bullmq") as {
  UnrecoverableError: new (message?: string) => Error;
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class InMemoryAtomicRedis implements IdempotencyRedisClient {
  private readonly store = new Map<string, string>();

  async set(
    key: string,
    value: string,
    _expiryMode: "EX",
    _ttlSeconds: number,
    nx?: "NX",
  ): Promise<"OK" | null> {
    if (nx === "NX" && this.store.has(key)) {
      return null;
    }
    this.store.set(key, value);
    return "OK";
  }

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }
}

function createMemoryLogStream(): { stream: Writable; chunks: string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return { stream, chunks };
}

describe("Gate 6: API Error, Redaction, Idempotency & Worker Contract", () => {
  it("returns 422 ErrorEnvelope on malformed JSON and invalid payloads, with UUID x-request-id", async () => {
    const { stream } = createMemoryLogStream();
    const app = buildApiServer({ logLevel: "silent", logStream: stream });

    try {
      const malformedRes = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: { "content-type": "application/json" },
        payload: "{bad-json",
      });

      expect(malformedRes.statusCode).toBe(422);
      expect(String(malformedRes.headers["x-request-id"])).toMatch(UUID_REGEX);
      const malformedBody = malformedRes.json() as {
        errors: { code: string; title: string; details?: unknown };
      };
      expect(malformedBody.errors.code).toBe("VALIDATION_ERROR");
      expect(malformedBody.errors.title).toBeTruthy();
      expect(malformedBody.errors.details).toBeDefined();

      const invalidPayloadRes = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ event: "" }),
      });

      expect(invalidPayloadRes.statusCode).toBe(422);
      expect(String(invalidPayloadRes.headers["x-request-id"])).toMatch(
        UUID_REGEX,
      );
      const invalidBody = invalidPayloadRes.json() as {
        errors: {
          code: string;
          title: string;
          details?: Record<string, string[]>;
        };
      };
      expect(invalidBody.errors.code).toBe("VALIDATION_ERROR");
      expect(invalidBody.errors.details?.event).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it("returns sanitized generic 500 with ZERO SQL/constraint/stack leak and includes UUID x-request-id", async () => {
    const { stream, chunks } = createMemoryLogStream();
    const app = buildApiServer({
      logLevel: "error",
      logStream: stream,
      registerExtraRoutes(instance) {
        instance.get("/__test/db-crash", async () => {
          throw new Error("raw postgres constraint t13_bookings_pkey");
        });
      },
    });

    try {
      const res = await app.inject({
        method: "GET",
        url: "/__test/db-crash",
      });

      expect(res.statusCode).toBe(500);
      expect(String(res.headers["x-request-id"])).toMatch(UUID_REGEX);

      const rawText = res.body;
      expect(rawText).not.toContain("t13_bookings_pkey");
      expect(rawText).not.toContain("postgres");
      expect(rawText).not.toContain("at ");

      const body = res.json() as { errors: { code: string; title: string } };
      expect(body).toEqual({
        errors: {
          code: "INTERNAL_SERVER_ERROR",
          title: "Internal server error",
        },
      });

      // Server-side log still captured the real error for operators
      expect(chunks.join("")).toContain("t13_bookings_pkey");
    } finally {
      await app.close();
    }
  });

  it("redacts sensitive headers/PII across top-level, 1-level, and 2-level nested objects in Pino logs", () => {
    const { stream, chunks } = createMemoryLogStream();
    const logger = createStandaloneLogger({
      name: "redaction-audit",
      level: "info",
      stream,
    });

    const secrets = {
      authTop: "Bearer secret_top_auth_999",
      apiKeyTop: "secret_top_apikey_999",
      passTop: "secret_top_pass_999",
      tokenTop: "secret_top_token_999",
      phoneTop: "+919876543210",
      emailTop: "guest.top@example.com",

      authL1: "Bearer secret_l1_auth_888",
      apiKeyL1: "secret_l1_apikey_888",
      passL1: "secret_l1_pass_888",
      tokenL1: "secret_l1_token_888",
      phoneL1: "+919876543211",
      emailL1: "guest.l1@example.com",

      authL2: "Bearer secret_l2_auth_777",
      apiKeyL2: "secret_l2_apikey_777",
      passL2: "secret_l2_pass_777",
      tokenL2: "secret_l2_token_777",
      phoneL2: "+919876543212",
      emailL2: "guest.l2@example.com",
    };

    logger.info(
      {
        authorization: secrets.authTop,
        "user-api-key": secrets.apiKeyTop,
        password: secrets.passTop,
        token: secrets.tokenTop,
        guest_phone: secrets.phoneTop,
        guest_email: secrets.emailTop,
        level1: {
          authorization: secrets.authL1,
          "user-api-key": secrets.apiKeyL1,
          password: secrets.passL1,
          token: secrets.tokenL1,
          guest_phone: secrets.phoneL1,
          guest_email: secrets.emailL1,
        },
        outer: {
          inner: {
            authorization: secrets.authL2,
            "user-api-key": secrets.apiKeyL2,
            password: secrets.passL2,
            token: secrets.tokenL2,
            guest_phone: secrets.phoneL2,
            guest_email: secrets.emailL2,
          },
        },
      },
      "Multi-depth PII redaction test",
    );

    const rawLog = chunks.join("");
    for (const secretValue of Object.values(secrets)) {
      expect(rawLog).not.toContain(secretValue);
    }

    const parsed = JSON.parse(rawLog.trim()) as {
      authorization: string;
      "user-api-key": string;
      password: string;
      token: string;
      guest_phone: string;
      guest_email: string;
      level1: Record<string, string>;
      outer: { inner: Record<string, string> };
    };

    const fields = [
      "authorization",
      "user-api-key",
      "password",
      "token",
      "guest_phone",
      "guest_email",
    ] as const;

    for (const field of fields) {
      expect(parsed[field]).toBe("[Redacted]");
      expect(parsed.level1[field]).toBe("[Redacted]");
      expect(parsed.outer.inner[field]).toBe("[Redacted]");
    }
  });

  it("enforces Idempotency-Key atomicity: concurrent -> 409, repeat -> cached 201, 500 -> deletes key for retry", async () => {
    const redis = new InMemoryAtomicRedis();
    const { stream } = createMemoryLogStream();
    let createdCount = 0;
    let shouldFailWith500 = false;

    const app = buildApiServer({
      redis,
      logLevel: "silent",
      logStream: stream,
      resolveHotelId: () => "hotel-uuid-123",
      onScaffoldCreate: async (input) => {
        if (shouldFailWith500) {
          throw new Error("simulated transient failure");
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
        createdCount += 1;
        return {
          recordNumber: createdCount,
          reference: input.reference,
          amountMinorUnits: input.amountMinorUnits,
        };
      },
    });

    try {
      // 1. Missing Idempotency-Key -> 422
      const missingRes = await app.inject({
        method: "POST",
        url: "/api/v1/scaffold/idempotent-command",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          reference: "BK-0",
          amountMinorUnits: "10000",
        }),
      });
      expect(missingRes.statusCode).toBe(422);

      // 2. Concurrent Promise.all with same key -> strictly 1 created, other gets 409
      const [first, second] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/v1/scaffold/idempotent-command",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-race-1",
          },
          payload: JSON.stringify({
            reference: "BK-RACE",
            amountMinorUnits: "250000",
          }),
        }),
        app.inject({
          method: "POST",
          url: "/api/v1/scaffold/idempotent-command",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-race-1",
          },
          payload: JSON.stringify({
            reference: "BK-RACE",
            amountMinorUnits: "250000",
          }),
        }),
      ]);

      const statuses = [first.statusCode, second.statusCode].sort();
      expect(statuses).toEqual([201, 409]);
      expect(createdCount).toBe(1);

      const winnerBody =
        first.statusCode === 201 ? first.json() : second.json();

      // 3. Repeat POST after completion -> replays cached 201 without re-executing handler
      const replay = await app.inject({
        method: "POST",
        url: "/api/v1/scaffold/idempotent-command",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-race-1",
        },
        payload: JSON.stringify({
          reference: "BK-RACE",
          amountMinorUnits: "250000",
        }),
      });
      expect(replay.statusCode).toBe(201);
      expect(replay.json()).toEqual(winnerBody);
      expect(createdCount).toBe(1);

      // 4. 500 error deletes the idempotency key so subsequent retry succeeds
      shouldFailWith500 = true;
      const failedAttempt = await app.inject({
        method: "POST",
        url: "/api/v1/scaffold/idempotent-command",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-retry-500",
        },
        payload: JSON.stringify({
          reference: "BK-RETRY",
          amountMinorUnits: "500000",
        }),
      });
      expect(failedAttempt.statusCode).toBe(500);
      expect(createdCount).toBe(1);

      shouldFailWith500 = false;
      const retryAttempt = await app.inject({
        method: "POST",
        url: "/api/v1/scaffold/idempotent-command",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-retry-500",
        },
        payload: JSON.stringify({
          reference: "BK-RETRY",
          amountMinorUnits: "500000",
        }),
      });
      expect(retryAttempt.statusCode).toBe(201);
      expect(createdCount).toBe(2);
    } finally {
      await app.close();
    }
  });

  it("BullMQ worker wraps non-429 4xx errors in UnrecoverableError while keeping 429 & 5xx retryable", async () => {
    const nonRetryableErrors = [
      new ValidationError("Bad OTA payload"),
      new UnauthorizedError("Invalid token"),
      new ForbiddenError("Tenant mismatch"),
      new ConflictError("Duplicate booking"),
      new AppError(400, "BAD_REQUEST", "Bad request"),
    ];

    for (const err of nonRetryableErrors) {
      const classified = classifyWorkerError(err);
      expect(classified).toBeInstanceOf(UnrecoverableError);

      const processor = createJobProcessor(async () => {
        throw err;
      });
      await expect(
        processor({} as Parameters<typeof processor>[0]),
      ).rejects.toBeInstanceOf(UnrecoverableError);
    }

    const rateLimit = new RateLimitError("Channex 429");
    const classified429 = classifyWorkerError(rateLimit);
    expect(classified429).not.toBeInstanceOf(UnrecoverableError);
    expect(computeBackoffDelay(1, classified429)).toBe(5_000);
    expect(computeBackoffDelay(2, classified429)).toBe(10_000);

    const serverErr = new AppError(502, "BAD_GATEWAY", "Upstream 502");
    const classified502 = classifyWorkerError(serverErr);
    expect(classified502).not.toBeInstanceOf(UnrecoverableError);
    expect(computeBackoffDelay(1, classified502)).toBe(1_000);
    expect(computeBackoffDelay(2, classified502)).toBe(2_000);
    expect(computeBackoffDelay(3, classified502)).toBe(4_000);
  });
});
