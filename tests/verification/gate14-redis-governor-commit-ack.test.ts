import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";
import { redisKeys } from "../../apps/cloud-worker/dist/redis-keys.js";
import {
  ARI_SYNC_DEFAULT_JOB_OPTIONS,
  ARI_SYNC_MAX_ATTEMPTS,
  type AriAuthHaltedAlertEvent,
  type AriDeadLetterEvent,
  type AriReprovisionRequiredEvent,
  type AriSyncJobData,
  computeAriExponentialBackoffMs,
  createAriSyncProcessor,
} from "../../apps/cloud-worker/dist/workers/ari-sync.worker.js";
import {
  assertAllowedBookingFeedPath,
  type BookingFeedHttpClient,
  type BookingIngestStore,
  createBookingIngestProcessor,
  ingestBookingRevisionsFeed,
  type PersistedBookingRevision,
} from "../../apps/cloud-worker/dist/workers/booking-ingest.worker.js";
import {
  ARI_RATE_LIMIT_LUA,
  RedisChannexStateStore,
  type RedisGovernorClient,
} from "../../apps/cloud-worker/dist/workers/redis-governor.js";
import {
  ChannexAuthHaltedError,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  ChannexTransientError,
  createChannexConfig,
  createChannexHttpClient,
} from "../../packages/channex-client/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const REDIS_URL = "redis://127.0.0.1:6379";
const VALID_UUID = "11111111-2222-4333-8444-555555555555";

const workerRequire = createRequire(
  path.join(REPO_ROOT, "apps", "cloud-worker", "package.json"),
);
const { UnrecoverableError } = workerRequire("bullmq") as {
  UnrecoverableError: new (message?: string) => Error;
};
const { Redis: RedisCtor } = workerRequire("ioredis") as {
  Redis: new (url: string, options?: Record<string, unknown>) => Redis;
};

function isTcpPortOpen(
  host: string,
  port: number,
  timeoutMs = 1_000,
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

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

class InMemoryLuaRedisDouble {
  private readonly entries = new Map<
    string,
    { value: string; expiresAtMs: number | null }
  >();
  private nowMs = 1_700_000_000_000;

  private readEntry(
    key: string,
  ): { value: string; expiresAtMs: number | null } | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAtMs !== null && entry.expiresAtMs <= this.nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  private pttlSync(key: string): number {
    const entry = this.readEntry(key);
    if (entry === undefined) {
      return -2;
    }
    if (entry.expiresAtMs === null) {
      return -1;
    }
    return Math.max(0, entry.expiresAtMs - this.nowMs);
  }

  async get(key: string): Promise<string | null> {
    return this.readEntry(key)?.value ?? null;
  }

  async set(
    key: string,
    value: string | Buffer | number,
    pxToken?: string,
    pxMs?: number | string,
  ): Promise<"OK"> {
    const expiresAtMs =
      pxToken === "PX" && pxMs !== undefined ? this.nowMs + Number(pxMs) : null;
    this.entries.set(key, { value: String(value), expiresAtMs });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      if (this.entries.delete(key)) {
        removed += 1;
      }
    }
    return removed;
  }

  async pttl(key: string): Promise<number> {
    return this.pttlSync(key);
  }

  async eval(
    script: string,
    numkeys: number,
    ...args: string[]
  ): Promise<[number, number, number, number, number, number]> {
    expect(script).toBe(ARI_RATE_LIMIT_LUA);
    expect(numkeys).toBe(3);

    const [
      propKey,
      routeKey,
      globalKey,
      propLimitArg,
      routeLimitArg,
      globalLimitArg,
      windowSecondsArg,
    ] = args;
    if (
      propKey === undefined ||
      routeKey === undefined ||
      globalKey === undefined
    ) {
      throw new Error("Missing keys for ARI_RATE_LIMIT_LUA");
    }

    const propLimit = Number(propLimitArg);
    const routeLimit = Number(routeLimitArg);
    const globalLimit = Number(globalLimitArg);
    const windowSeconds = Number(windowSecondsArg);

    const propCount = Number(this.readEntry(propKey)?.value ?? "0");
    const routeCount = Number(this.readEntry(routeKey)?.value ?? "0");
    const globalCount = Number(this.readEntry(globalKey)?.value ?? "0");

    const healTtl = (key: string): number => {
      let pttl = this.pttlSync(key);
      if (pttl <= 0) {
        const existing = this.readEntry(key);
        if (existing !== undefined) {
          existing.expiresAtMs = this.nowMs + windowSeconds * 1000;
        }
        pttl = windowSeconds * 1000;
      }
      return pttl;
    };

    if (propCount >= propLimit) {
      return [0, 1, propCount, routeCount, globalCount, healTtl(propKey)];
    }
    if (routeCount >= routeLimit) {
      return [0, 2, propCount, routeCount, globalCount, healTtl(routeKey)];
    }
    if (globalCount >= globalLimit) {
      return [0, 3, propCount, routeCount, globalCount, healTtl(globalKey)];
    }

    const incrKey = (key: string): { next: number; pttl: number } => {
      const existing = this.readEntry(key);
      const next = (existing === undefined ? 0 : Number(existing.value)) + 1;
      const prevPttl = this.pttlSync(key);
      const expiresAtMs =
        next === 1 || prevPttl <= 0
          ? this.nowMs + windowSeconds * 1000
          : (existing?.expiresAtMs ?? this.nowMs + windowSeconds * 1000);
      this.entries.set(key, { value: String(next), expiresAtMs });
      return { next, pttl: Math.max(0, expiresAtMs - this.nowMs) };
    };

    const pRes = incrKey(propKey);
    const rRes = incrKey(routeKey);
    const gRes = incrKey(globalKey);
    return [
      1,
      0,
      pRes.next,
      rRes.next,
      gRes.next,
      Math.max(pRes.pttl, rRes.pttl, gRes.pttl),
    ];
  }
}

function makeFakeJob<TData>(
  data: TData,
  name = "ari-avail",
): Parameters<ReturnType<typeof createAriSyncProcessor>>[0] {
  return {
    id: "job-gate14-1",
    name,
    data,
  } as unknown as Parameters<ReturnType<typeof createAriSyncProcessor>>[0];
}

describe("Gate 14: Atomic Lua Redis Governor, 0%-CPU Worker & Commit-Before-ACK", () => {
  it("builds all 6 canonical chx:* keys and proves zero chx_circuit_auth_halted typo and zero setTimeout/while retry loops in workers", () => {
    expect(redisKeys.channexCircuitAuthHalted()).toBe(
      "chx:circuit:auth_halted",
    );
    expect(redisKeys.channexCooldownGlobal()).toBe("chx:cooldown:global");
    expect(redisKeys.channexCooldownPropAvail("prop_A")).toBe(
      "chx:cooldown:prop:avail:prop_A",
    );
    expect(redisKeys.channexCooldownPropRestr("prop_A")).toBe(
      "chx:cooldown:prop:restr:prop_A",
    );
    expect(redisKeys.channexRateAvail("prop_A")).toBe("chx:rate:avail:prop_A");
    expect(redisKeys.channexRateRestr("prop_A")).toBe("chx:rate:restr:prop_A");

    // Static scan across ALL apps/cloud-worker/src/**/*.ts for underscore typo
    const cloudWorkerSrc = path.join(REPO_ROOT, "apps", "cloud-worker", "src");
    const allSrcFiles = collectTsFiles(cloudWorkerSrc);
    expect(allSrcFiles.length).toBeGreaterThan(0);

    for (const filePath of allSrcFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      const rel = path.relative(REPO_ROOT, filePath);
      expect(
        content,
        `${rel} must never contain underscore typo chx_circuit_auth_halted`,
      ).not.toContain("chx_circuit_auth_halted");
    }

    // Static scan across apps/cloud-worker/src/workers/**/*.ts for 0%-CPU discipline
    const workersDir = path.join(cloudWorkerSrc, "workers");
    const workerFiles = collectTsFiles(workersDir);
    expect(workerFiles.length).toBeGreaterThanOrEqual(3);

    for (const filePath of workerFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      const rel = path.relative(REPO_ROOT, filePath);
      expect(content, `${rel} must not use setTimeout`).not.toMatch(
        /\bsetTimeout\s*\(/,
      );
      expect(content, `${rel} must not use setInterval`).not.toMatch(
        /\bsetInterval\s*\(/,
      );
      expect(content, `${rel} must not use while(...) loops`).not.toMatch(
        /\bwhile\s*\(/,
      );
    }
  });

  it("enforces deterministic Lua governor contract: 12 parallel -> strictly 8 allowed / 4 throttled, valid TTL, isolated cooldowns & persistent auth_halted", async () => {
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('GET', KEYS[1])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('INCR', KEYS[1])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('PTTL', KEYS[1])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('EXPIRE', KEYS[1]");

    const fakeRedis = new InMemoryLuaRedisDouble();
    const store = new RedisChannexStateStore(
      fakeRedis as unknown as RedisGovernorClient,
    );

    // End-to-end through createChannexHttpClient with 12 parallel avail pushes
    let fetchCount = 0;
    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "gate14_governor_key",
      defaultGroupId: VALID_UUID,
    });
    const client = createChannexHttpClient(
      config,
      async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ data: { ok: true } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { stateStore: store },
    );

    const settled = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        client.post(
          "/api/v1/availability",
          { values: [{ property_id: "prop_A" }] },
          { ariBucket: "avail", channexPropertyId: "prop_A" },
        ),
      ),
    );

    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(8);
    expect(rejected).toHaveLength(4);
    expect(fetchCount).toBe(8);
    for (const rej of rejected) {
      expect(rej.reason).toBeInstanceOf(ChannexRateLimitError);
    }

    const pttl = await fakeRedis.pttl("chx:rate:avail:prop_A");
    expect(pttl).toBeGreaterThan(0);
    expect(pttl).toBeLessThanOrEqual(60_000);
    expect(await fakeRedis.get("chx:rate:avail:prop_A")).toBe("8");

    // Cooldown isolation + persistent auth_halted
    await store.setCooldown(
      { kind: "property", bucket: "avail", channexPropertyId: "prop_A" },
      31_000,
    );
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "avail",
        channexPropertyId: "prop_A",
      }),
    ).toBe(31_000);
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "restr",
        channexPropertyId: "prop_A",
      }),
    ).toBe(0);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(0);

    await store.tripAuthHalted();
    expect(await store.isAuthHalted()).toBe(true);
    expect(await fakeRedis.pttl("chx:circuit:auth_halted")).toBe(-1);
    await store.clearAuthHalted();
    expect(await store.isAuthHalted()).toBe(false);
  });

  describe("Live Docker Redis Governor (127.0.0.1:6379)", () => {
    const suffix = `gate14_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const propA = `prop_A_${suffix}`;
    const keysToCleanup = [
      redisKeys.channexCircuitAuthHalted(),
      redisKeys.channexCooldownGlobal(),
      redisKeys.channexCooldownPropAvail(propA),
      redisKeys.channexCooldownPropRestr(propA),
      redisKeys.channexRateAvail(propA),
      redisKeys.channexRateRestr(propA),
      redisKeys.channexRateRoute("avail"),
      redisKeys.channexRateRoute("restr"),
      redisKeys.channexRateGlobalMin(),
    ];

    let activeRedis: Redis | undefined;

    afterEach(async () => {
      if (activeRedis !== undefined) {
        await activeRedis.del(...keysToCleanup);
        await activeRedis.quit();
        activeRedis = undefined;
      }
    });

    it("enforces atomic 12-parallel 8/4 Lua limit, valid TTL, isolated cooldowns & persistent auth_halted against live Redis", async (ctx) => {
      const reachable = await isTcpPortOpen("127.0.0.1", 6379);
      if (!reachable) {
        ctx.skip();
        return;
      }

      const redis = new RedisCtor(REDIS_URL, {
        maxRetriesPerRequest: 1,
        connectTimeout: 3_000,
      });
      activeRedis = redis;

      expect(await redis.ping()).toBe("PONG");
      await redis.del(...keysToCleanup);

      const store = new RedisChannexStateStore(redis);

      const results = await Promise.all(
        Array.from({ length: 12 }, () => store.consumeAriSlot("avail", propA)),
      );
      const allowed = results.filter((r) => r.allowed);
      const throttled = results.filter((r) => !r.allowed);

      expect(allowed).toHaveLength(8);
      expect(throttled).toHaveLength(4);
      expect(await redis.get(redisKeys.channexRateAvail(propA))).toBe("8");

      const livePttl = await redis.pttl(redisKeys.channexRateAvail(propA));
      expect(livePttl).toBeGreaterThan(0);
      expect(livePttl).toBeLessThanOrEqual(60_000);

      for (const r of throttled) {
        expect(r.count).toBe(8);
        expect(r.ttlMs).toBeGreaterThan(0);
        expect(r.ttlMs).toBeLessThanOrEqual(60_000);
      }

      await store.setCooldown(
        { kind: "property", bucket: "avail", channexPropertyId: propA },
        15_000,
      );
      expect(
        await store.getCooldownMs({
          kind: "property",
          bucket: "avail",
          channexPropertyId: propA,
        }),
      ).toBeGreaterThan(0);
      expect(
        await store.getCooldownMs({
          kind: "property",
          bucket: "restr",
          channexPropertyId: propA,
        }),
      ).toBe(0);
      expect(await store.getCooldownMs({ kind: "global" })).toBe(0);

      await store.tripAuthHalted();
      expect(await store.isAuthHalted()).toBe(true);
      expect(await redis.pttl(redisKeys.channexCircuitAuthHalted())).toBe(-1);
      await store.clearAuthHalted();
      expect(await store.isAuthHalted()).toBe(false);
    });
  });

  it("ari-sync.worker rejects mixed-property batches (0 fetches), requeues 429 at (retryAfter + 1) * 1000ms, wraps 401/404/422 in UnrecoverableError, and uses 5x backoff on 5xx", async () => {
    // 1. Mixed-property batch (2 properties in 1 call) -> UnrecoverableError, 0 fetches
    let pushCalls = 0;
    const mixedProcessor = createAriSyncProcessor({
      pushAri: async () => {
        pushCalls += 1;
        return { ok: true };
      },
    });

    await expect(
      mixedProcessor(
        makeFakeJob<AriSyncJobData>({
          channex_property_id: "prop_A",
          bucket: "avail",
          values: [
            { property_id: "prop_A", room_type_id: "rt-1", availability: 3 },
            { property_id: "prop_B", room_type_id: "rt-2", availability: 5 },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(pushCalls).toBe(0);

    // Mismatched single property_id vs job channex_property_id -> UnrecoverableError, 0 fetches
    await expect(
      mixedProcessor(
        makeFakeJob<AriSyncJobData>({
          channex_property_id: "prop_A",
          bucket: "avail",
          values: [
            { property_id: "prop_B", room_type_id: "rt-2", availability: 5 },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(pushCalls).toBe(0);

    // 2. ChannexRateLimitError -> BullMQ delayed requeue at (retryAfter + 1) * 1000ms
    const addedJobs: Array<{
      name: string;
      data: AriSyncJobData;
      opts?: Record<string, unknown>;
    }> = [];
    const rateLimitedProcessor = createAriSyncProcessor({
      pushAri: async () => {
        throw new ChannexRateLimitError({
          bucket: "avail",
          propertyId: "prop_A",
          retryAfterSeconds: 30,
        });
      },
      queue: {
        async add(name, data, opts) {
          addedJobs.push({
            name,
            data,
            opts: opts as Record<string, unknown> | undefined,
          });
        },
      },
    });

    const validJobData: AriSyncJobData = {
      channex_property_id: "prop_A",
      bucket: "avail",
      values: [
        { property_id: "prop_A", room_type_id: "rt-1", availability: 4 },
      ],
    };

    const rlResult = await rateLimitedProcessor(makeFakeJob(validJobData));
    expect(rlResult).toEqual({
      status: "requeued_delayed",
      channex_property_id: "prop_A",
      bucket: "avail",
      delayMs: 31_000,
      retryAfterSeconds: 30,
    });
    expect(addedJobs).toHaveLength(1);
    expect(addedJobs[0]?.opts?.delay).toBe(31_000);

    // 3. 401 -> onPoAlert + UnrecoverableError
    const poAlerts: AriAuthHaltedAlertEvent[] = [];
    const authProcessor = createAriSyncProcessor({
      pushAri: async () => {
        throw new ChannexAuthHaltedError("Revoked key");
      },
      onPoAlert: (evt) => {
        poAlerts.push(evt);
      },
    });
    await expect(
      authProcessor(makeFakeJob(validJobData)),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(poAlerts).toHaveLength(1);
    expect(poAlerts[0]?.channex_property_id).toBe("prop_A");

    // 4. 404 -> onReprovisionRequired + UnrecoverableError
    const reprovEvents: AriReprovisionRequiredEvent[] = [];
    const notFoundProcessor = createAriSyncProcessor({
      pushAri: async () => {
        throw new ChannexReprovisionRequiredError({
          channexPropertyId: "prop_A",
        });
      },
      onReprovisionRequired: (evt) => {
        reprovEvents.push(evt);
      },
    });
    await expect(
      notFoundProcessor(makeFakeJob(validJobData)),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(reprovEvents).toHaveLength(1);
    expect(reprovEvents[0]?.channex_property_id).toBe("prop_A");
    expect(reprovEvents[0]?.error.code).toBe("CHANNEX_REPROVISION_REQUIRED");

    // 5. 422 -> onDeadLetter preserving errors.details + UnrecoverableError
    const deadLetters: AriDeadLetterEvent[] = [];
    const validationDetails = { rate: ["invalid decimal"] };
    const nonRetryableProcessor = createAriSyncProcessor({
      pushAri: async () => {
        throw new ChannexNonRetryableError(
          422,
          "Validation failed",
          validationDetails,
        );
      },
      onDeadLetter: (evt) => {
        deadLetters.push(evt);
      },
    });
    await expect(
      nonRetryableProcessor(makeFakeJob(validJobData)),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]?.statusCode).toBe(422);
    expect(deadLetters[0]?.details).toEqual(validationDetails);

    // 6. 5xx ChannexTransientError -> rethrown directly (NOT UnrecoverableError) + 5x backoff 2s..32s
    const transientProcessor = createAriSyncProcessor({
      pushAri: async () => {
        throw new ChannexTransientError({
          statusCode: 503,
          message: "Service Unavailable",
        });
      },
    });

    let transientErr: unknown;
    try {
      await transientProcessor(makeFakeJob(validJobData));
    } catch (err) {
      transientErr = err;
    }
    expect(transientErr).toBeInstanceOf(ChannexTransientError);
    expect(transientErr).not.toBeInstanceOf(UnrecoverableError);

    expect(ARI_SYNC_MAX_ATTEMPTS).toBe(5);
    expect(ARI_SYNC_DEFAULT_JOB_OPTIONS.attempts).toBe(5);
    expect([1, 2, 3, 4, 5].map(computeAriExponentialBackoffMs)).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000,
    ]);
  });

  it("booking-ingest.worker enforces global feed, blocks forbidden paths, guarantees Commit-Before-ACK, and preserves unmasked PII on '***'", async () => {
    // 1. Forbidden paths + filter[property_id] (including URL-encoded) hard-blocked with 0 fetches
    const forbiddenPaths = [
      "/api/v1/messages",
      "/messages",
      "/api/v1/message_threads",
      "/api/v1/live_feed",
      "/api/v1/booking_revisions/feed?filter[property_id]=prop_A",
      "/api/v1/booking_revisions/feed?filter%5Bproperty_id%5D=prop_A",
    ];

    for (const badPath of forbiddenPaths) {
      expect(() => assertAllowedBookingFeedPath(badPath)).toThrow(
        UnrecoverableError,
      );
    }

    let blockedFetchCount = 0;
    const blockedClient: BookingFeedHttpClient = {
      async get() {
        blockedFetchCount += 1;
        return { data: { data: [] } };
      },
      async post() {
        blockedFetchCount += 1;
        return { data: { ok: true } };
      },
    };
    const noopStore: BookingIngestStore = {
      async withTransaction(fn) {
        return fn({
          async findExistingGuestPii() {
            return null;
          },
          async upsertBookingRevision() {
            // Intentional no-op: forbidden paths must throw before any DB write
          },
        });
      },
    };

    const bookingProcessor = createBookingIngestProcessor({
      client: blockedClient,
      store: noopStore,
    });
    for (const badPath of forbiddenPaths) {
      await expect(
        bookingProcessor({
          id: "job-bad-path",
          name: "booking-feed-poll",
          data: { feedPath: badPath },
        } as unknown as Parameters<typeof bookingProcessor>[0]),
      ).rejects.toBeInstanceOf(UnrecoverableError);
    }
    expect(blockedFetchCount).toBe(0);

    // 2. DB crash BEFORE COMMIT -> POST /ack MUST NEVER be called
    const crashGetUrls: string[] = [];
    const crashAckUrls: string[] = [];

    const crashClient: BookingFeedHttpClient = {
      async get<T>(requestPath: string) {
        crashGetUrls.push(requestPath);
        return {
          status: 200,
          ok: true,
          data: {
            data: [
              {
                id: "rev-crash-001",
                attributes: {
                  booking_id: "bk-crash-001",
                  property_id: "prop_A",
                  status: "new",
                  customer: {
                    name: "Priya",
                    surname: "Sharma",
                    email: "priya@example.com",
                    phone: "+919876543210",
                  },
                },
              },
            ],
            meta: { page: 1, limit: 100, total: 1 },
          } as T,
        };
      },
      async post<T>(requestPath: string) {
        crashAckUrls.push(requestPath);
        return { status: 200, ok: true, data: { ok: true } as T };
      },
    };

    const crashingStore: BookingIngestStore = {
      async withTransaction(fn) {
        await fn({
          async findExistingGuestPii() {
            return null;
          },
          async upsertBookingRevision() {
            // Upsert succeeds inside TX, then DB crashes before COMMIT!
          },
        });
        throw new Error("PostgreSQL connection lost before COMMIT");
      },
    };

    await expect(
      ingestBookingRevisionsFeed({
        client: crashClient,
        store: crashingStore,
      }),
    ).rejects.toThrow(/before COMMIT/i);

    expect(crashGetUrls).toEqual([
      "/api/v1/booking_revisions/feed?pagination[page]=1&pagination[limit]=100",
    ]);
    expect(crashGetUrls[0]).not.toContain("filter[property_id]");
    expect(crashAckUrls).toHaveLength(0);

    // 3. Commit-Before-ACK ordering + re-ingest with phone:"***" & email:"***" preserves real guest PII
    const persistedByBooking = new Map<string, PersistedBookingRevision>();
    const eventOrder: string[] = [];
    const ackCalls: string[] = [];

    let feedCallIndex = 0;
    const piiClient: BookingFeedHttpClient = {
      async get<T>(requestPath: string) {
        feedCallIndex += 1;
        expect(requestPath).toBe(
          "/api/v1/booking_revisions/feed?pagination[page]=1&pagination[limit]=100",
        );
        expect(requestPath).not.toContain("filter[property_id]");

        if (feedCallIndex === 1) {
          return {
            status: 200,
            ok: true,
            data: {
              data: [
                {
                  id: "rev-initial-1",
                  attributes: {
                    booking_id: "bk-guest-42",
                    property_id: "prop_A",
                    status: "new",
                    customer: {
                      name: "Rohan",
                      surname: "Verma",
                      email: "rohan.verma@example.com",
                      phone: "+919911223344",
                    },
                  },
                },
              ],
              meta: { page: 1, limit: 100, total: 1 },
            } as T,
          };
        }

        // Second poll returns masked "***" PII for an already-ACKed/closed booking
        return {
          status: 200,
          ok: true,
          data: {
            data: [
              {
                id: "rev-reingest-2",
                attributes: {
                  booking_id: "bk-guest-42",
                  property_id: "prop_A",
                  status: "modified",
                  customer: {
                    name: "***",
                    surname: "***",
                    email: "***",
                    phone: "***",
                  },
                },
              },
            ],
            meta: { page: 1, limit: 100, total: 1 },
          } as T,
        };
      },
      async post<T>(requestPath: string) {
        eventOrder.push(`ACK:${requestPath}`);
        ackCalls.push(requestPath);
        return { status: 200, ok: true, data: { ok: true } as T };
      },
    };

    const durableStore: BookingIngestStore = {
      async withTransaction(fn) {
        let staged: PersistedBookingRevision | undefined;
        await fn({
          async findExistingGuestPii(bookingId) {
            return persistedByBooking.get(bookingId)?.guest ?? null;
          },
          async upsertBookingRevision(record) {
            staged = record;
          },
        });
        if (staged !== undefined) {
          persistedByBooking.set(staged.booking_id, staged);
          eventOrder.push(`COMMIT:${staged.revision_id}`);
        }
      },
    };

    const run1 = await ingestBookingRevisionsFeed({
      client: piiClient,
      store: durableStore,
    });
    expect(run1.revisionsCommitted).toBe(1);
    expect(run1.revisionsAcked).toBe(1);
    expect(eventOrder).toEqual([
      "COMMIT:rev-initial-1",
      "ACK:/api/v1/booking_revisions/rev-initial-1/ack",
    ]);

    const run2 = await ingestBookingRevisionsFeed({
      client: piiClient,
      store: durableStore,
    });
    expect(run2.revisionsCommitted).toBe(1);
    expect(run2.revisionsAcked).toBe(1);
    expect(ackCalls).toEqual([
      "/api/v1/booking_revisions/rev-initial-1/ack",
      "/api/v1/booking_revisions/rev-reingest-2/ack",
    ]);

    const storedAfterMask = persistedByBooking.get("bk-guest-42");
    expect(storedAfterMask?.guest).toEqual({
      name: "Rohan",
      surname: "Verma",
      email: "rohan.verma@example.com",
      phone: "+919911223344",
    });
  });
});
