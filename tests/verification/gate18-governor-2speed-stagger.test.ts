import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";
import { computeNightlySyncOffsetSeconds } from "../../apps/cloud-worker/dist/cron/nightly-full-sync.js";
import { redisKeys } from "../../apps/cloud-worker/dist/redis-keys.js";
import {
  type AriDirtyBatchJobData,
  type AriSyncDataSource,
  type AriSyncDelayQueueLike,
  createAriSyncProcessor,
  enqueueAriDirtyBatch,
} from "../../apps/cloud-worker/dist/workers/ari-sync.worker.js";
import {
  ARI_FIFO_LOCK_RELEASE_LUA,
  ARI_RATE_LIMIT_LUA,
  RedisChannexStateStore,
  type RedisGovernorClient,
} from "../../apps/cloud-worker/dist/workers/redis-governor.js";
import {
  type ChannexAvailabilityUpdate,
  createChannexConfig,
  createChannexHttpClient,
} from "../../packages/channex-client/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const REDIS_URL = "redis://127.0.0.1:6379";
const VALID_UUID = "11111111-2222-4333-8444-555555555555";

const workerRequire = createRequire(
  path.join(REPO_ROOT, "apps", "cloud-worker", "package.json"),
);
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

class Deterministic4LayerLuaRedisDouble implements RedisGovernorClient {
  readonly entries = new Map<
    string,
    { value: string; expiresAtMs: number | null }
  >();
  private nowMs = 1_700_000_000_000;

  private readEntry(key: string) {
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
    ...args: Array<string | number>
  ): Promise<"OK" | null> {
    let pxMs: number | undefined;
    let isNx = false;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "PX" && args[i + 1] !== undefined) {
        pxMs = Number(args[i + 1]);
        i += 1;
      } else if (args[i] === "NX") {
        isNx = true;
      }
    }
    if (isNx && this.readEntry(key) !== undefined) {
      return null;
    }
    this.entries.set(key, {
      value: String(value),
      expiresAtMs: pxMs !== undefined ? this.nowMs + pxMs : null,
    });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0;
    for (const k of keys) {
      if (this.entries.delete(k)) {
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
    ...args: Array<string | number>
  ): Promise<unknown> {
    if (script === ARI_FIFO_LOCK_RELEASE_LUA) {
      expect(numkeys).toBe(1);
      const [lockKey, ownerToken] = args as [string, string];
      const existing = this.readEntry(lockKey);
      if (existing !== undefined && existing.value === ownerToken) {
        this.entries.delete(lockKey);
        return 1;
      }
      return 0;
    }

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
    ] = args as [string, string, string, string, string, string, string];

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

    const p = incrKey(propKey);
    const r = incrKey(routeKey);
    const g = incrKey(globalKey);
    return [1, 0, p.next, r.next, g.next, Math.max(p.pttl, r.pttl, g.pttl)];
  }
}

describe("Gate 18: 4-Layer Redis Governor, FIFO Lock, 2-Speed BullMQ, Nightly Stagger & Staging Smoke", () => {
  it("enforces all 4 atomic Lua layers (8/min prop, 240/min route, 500/min global, 0 race leaks, 60s TTL) and 30s FIFO lock compare-and-delete", async () => {
    const fakeRedis = new Deterministic4LayerLuaRedisDouble();
    const store = new RedisChannexStateStore(fakeRedis);

    // Layer 1 & 2: 8/min per property per bucket (avail & restr independent)
    const propParallel = await Promise.all(
      Array.from({ length: 12 }, () => store.consumeAriSlot("avail", "prop_1")),
    );
    expect(propParallel.filter((r) => r.allowed)).toHaveLength(8);
    expect(propParallel.filter((r) => !r.allowed)).toHaveLength(4);
    for (const blocked of propParallel.filter((r) => !r.allowed)) {
      expect(blocked.blockedLayer).toBe("property");
      expect(blocked.ttlMs).toBeGreaterThan(0);
      expect(blocked.ttlMs).toBeLessThanOrEqual(60_000);
    }
    // Zero counter pollution on route & global when property limit rejects
    expect(await fakeRedis.get(redisKeys.channexRateAvail("prop_1"))).toBe("8");
    expect(await fakeRedis.get(redisKeys.channexRateRoute("avail"))).toBe("8");
    expect(await fakeRedis.get(redisKeys.channexRateGlobalMin())).toBe("8");
    expect(await fakeRedis.pttl(redisKeys.channexRateAvail("prop_1"))).toBe(
      60_000,
    );

    // restr bucket on prop_1 is independent of avail
    const restrSlot = await store.consumeAriSlot("restr", "prop_1");
    expect(restrSlot.allowed).toBe(true);
    expect(restrSlot.propertyCount).toBe(1);

    // Layer 3: 240/min route cap across multiple properties (zero partial increment on rejection)
    await fakeRedis.set(
      redisKeys.channexRateRoute("avail"),
      "240",
      "PX",
      45_000,
    );
    const routeBlocked = await store.consumeAriSlot("avail", "prop_fresh_2");
    expect(routeBlocked.allowed).toBe(false);
    expect(routeBlocked.blockedLayer).toBe("route");
    expect(
      await fakeRedis.get(redisKeys.channexRateAvail("prop_fresh_2")),
    ).toBeNull();
    expect(await fakeRedis.get(redisKeys.channexRateRoute("avail"))).toBe(
      "240",
    );

    // Layer 4: 500/min global cap (zero partial increment on rejection)
    await fakeRedis.set(redisKeys.channexRateGlobalMin(), "500", "PX", 50_000);
    const globalBlocked = await store.consumeAriSlot("restr", "prop_fresh_3");
    expect(globalBlocked.allowed).toBe(false);
    expect(globalBlocked.blockedLayer).toBe("global");
    expect(
      await fakeRedis.get(redisKeys.channexRateRestr("prop_fresh_3")),
    ).toBeNull();
    expect(await fakeRedis.get(redisKeys.channexRateGlobalMin())).toBe("500");

    // 30s FIFO lock chx:lock:ari:{bucket}:{id}: blocks concurrent push & refuses non-owner unlock
    const lockKey = redisKeys.channexAriLock("avail", "prop_lock_1");
    expect(lockKey).toBe("chx:lock:ari:avail:prop_lock_1");

    const acquiredA = await store.acquireAriLock(
      "avail",
      "prop_lock_1",
      "owner-token-A",
    );
    expect(acquiredA).toBe(true);
    expect(await fakeRedis.pttl(lockKey)).toBe(30_000);

    // Concurrent stale push with different token MUST be blocked
    const acquiredB = await store.acquireAriLock(
      "avail",
      "prop_lock_1",
      "stale-token-B",
    );
    expect(acquiredB).toBe(false);

    // Non-owner unlock MUST be refused
    const wrongRelease = await store.releaseAriLock(
      "avail",
      "prop_lock_1",
      "stale-token-B",
    );
    expect(wrongRelease).toBe(false);
    expect(await fakeRedis.get(lockKey)).toBe("owner-token-A");

    // Owner unlock succeeds
    const ownerRelease = await store.releaseAriLock(
      "avail",
      "prop_lock_1",
      "owner-token-A",
    );
    expect(ownerRelease).toBe(true);
    expect(await fakeRedis.get(lockKey)).toBeNull();
  });

  describe("Live Docker Redis 4-Layer Governor & FIFO Lock (127.0.0.1:6379)", () => {
    const suffix = `gate18_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const propA = `prop_A_${suffix}`;
    const keysToCleanup = [
      redisKeys.channexRateAvail(propA),
      redisKeys.channexRateRestr(propA),
      redisKeys.channexRateRoute("avail"),
      redisKeys.channexRateRoute("restr"),
      redisKeys.channexRateGlobalMin(),
      redisKeys.channexAriLock("avail", propA),
    ];

    let activeRedis: Redis | undefined;

    afterEach(async () => {
      if (activeRedis !== undefined) {
        await activeRedis.del(...keysToCleanup);
        await activeRedis.quit();
        activeRedis = undefined;
      }
    });

    it("executes atomic 4-layer Lua script and compare-and-delete FIFO lock against live Redis", async (ctx) => {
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

      await redis.del(...keysToCleanup);
      const store = new RedisChannexStateStore(redis);

      const results = await Promise.all(
        Array.from({ length: 12 }, () => store.consumeAriSlot("avail", propA)),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(8);
      expect(results.filter((r) => !r.allowed)).toHaveLength(4);
      expect(await redis.get(redisKeys.channexRateAvail(propA))).toBe("8");
      expect(
        await redis.pttl(redisKeys.channexRateAvail(propA)),
      ).toBeGreaterThan(0);

      expect(await store.acquireAriLock("avail", propA, "live-token-1")).toBe(
        true,
      );
      expect(await store.acquireAriLock("avail", propA, "live-token-2")).toBe(
        false,
      );
      expect(await store.releaseAriLock("avail", propA, "live-token-2")).toBe(
        false,
      );
      expect(await store.releaseAriLock("avail", propA, "live-token-1")).toBe(
        true,
      );
    });
  });

  it("implements 2-speed BullMQ (avail===0 express delay:0 priority:1 preempting 3000ms priority:5 debounce) and live recompute at send time", async () => {
    // Fake BullMQ queue tracking waiting/delayed jobs by jobId
    interface StoredJob {
      id: string;
      name: string;
      data: AriDirtyBatchJobData;
      delay: number;
      priority: number;
      state: "delayed" | "waiting" | "removed";
    }
    const jobsById = new Map<string, StoredJob>();

    const fakeQueue: AriSyncDelayQueueLike = {
      async add(name, data, opts) {
        const jobId = String(opts?.jobId ?? randomUUID());
        jobsById.set(jobId, {
          id: jobId,
          name,
          data: data as AriDirtyBatchJobData,
          delay: Number(opts?.delay ?? 0),
          priority: Number(opts?.priority ?? 0),
          state: Number(opts?.delay ?? 0) > 0 ? "delayed" : "waiting",
        });
      },
      async getJob(jobId: string) {
        const job = jobsById.get(jobId);
        if (job === undefined || job.state === "removed") {
          return null;
        }
        return {
          id: job.id,
          async getState() {
            return job.state;
          },
          async remove() {
            job.state = "removed";
            jobsById.delete(job.id);
          },
        };
      },
    };

    // 1. Normal availability update -> 3,000ms debounce, priority 5, jobId ari:batch:avail:prop_A
    const debounceRes = await enqueueAriDirtyBatch(fakeQueue, {
      hotelId: "hotel_A",
      channexPropertyId: "prop_A",
      bucket: "avail",
      availability: 4,
    });
    expect(debounceRes.lane).toBe("debounce");
    expect(debounceRes.jobId).toBe("ari:batch:avail:prop_A");
    expect(debounceRes.delayMs).toBe(3_000);
    expect(debounceRes.priority).toBe(5);
    expect(jobsById.has("ari:batch:avail:prop_A")).toBe(true);

    // 2. Urgent availability === 0 -> delay 0, priority 1, preempts & cancels waiting debounce job
    const expressRes = await enqueueAriDirtyBatch(fakeQueue, {
      hotelId: "hotel_A",
      channexPropertyId: "prop_A",
      bucket: "avail",
      availability: 0,
    });
    expect(expressRes.lane).toBe("express");
    expect(expressRes.delayMs).toBe(0);
    expect(expressRes.priority).toBe(1);
    expect(expressRes.preemptedDebounceJob).toBe(true);
    expect(jobsById.has("ari:batch:avail:prop_A")).toBe(false);

    // 3. Live recompute at send time: after 5 bookings + 2 cancellations during cooldown (start 10 -> 10 - 5 + 2 = 7), only final truth (7) is pushed!
    let liveFreeUnits = 10;
    for (let i = 0; i < 5; i += 1) {
      liveFreeUnits -= 1; // 5 bookings
    }
    for (let i = 0; i < 2; i += 1) {
      liveFreeUnits += 1; // 2 cancellations
    }
    expect(liveFreeUnits).toBe(7);

    const pushedBodies: Array<{ values: ChannexAvailabilityUpdate[] }> = [];
    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "gate18_live_recompute_key",
      defaultGroupId: VALID_UUID,
    });
    const client = createChannexHttpClient(config, async (_url, init) => {
      pushedBodies.push(
        JSON.parse(String(init?.body)) as {
          values: ChannexAvailabilityUpdate[];
        },
      );
      return new Response(
        JSON.stringify({ data: [{ id: "task-live-truth-7" }] }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const dataSource: AriSyncDataSource = {
      async consumePendingDirtyMarkers() {
        return {
          markerIds: ["m1", "m2", "m3", "m4", "m5", "m6", "m7"],
          dateFrom: "2026-12-20",
          dateTo: "2026-12-20",
          roomTypeIds: ["rt_1"],
        };
      },
      async computeLiveAvailability() {
        return [
          {
            property_id: "prop_A",
            room_type_id: "rt_1",
            date: "2026-12-20",
            availability: liveFreeUnits,
          },
        ];
      },
      async computeLiveRestrictions() {
        return [];
      },
    };

    const fakeRedis = new Deterministic4LayerLuaRedisDouble();
    const stateStore = new RedisChannexStateStore(fakeRedis);

    const processor = createAriSyncProcessor({
      channexClient: client,
      dataSource,
      stateStore,
    });

    const job = {
      id: expressRes.jobId,
      name: expressRes.jobName,
      data: {
        hotel_id: "hotel_A",
        channex_property_id: "prop_A",
        bucket: "avail",
        mode: "dirty_recompute",
        lane: "express",
      } satisfies AriDirtyBatchJobData,
    } as unknown as Parameters<typeof processor>[0];

    const runResult = await processor(job);
    expect(runResult.status).toBe("synced");
    expect(pushedBodies).toHaveLength(1);
    expect(pushedBodies[0]?.values).toEqual([
      {
        property_id: "prop_A",
        room_type_id: "rt_1",
        date: "2026-12-20",
        availability: 7,
      },
    ]);
  });

  it("spreads 500 random hotel UUIDs uniformly across [0, 3599] with < 25 hotels in any single minute", () => {
    const minuteBuckets = new Array<number>(60).fill(0);

    for (let i = 0; i < 500; i += 1) {
      const hotelId = randomUUID();
      const offset = computeNightlySyncOffsetSeconds(hotelId);
      expect(Number.isInteger(offset)).toBe(true);
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThanOrEqual(3_599);

      const minute = Math.floor(offset / 60);
      minuteBuckets[minute] = (minuteBuckets[minute] ?? 0) + 1;
    }

    const maxInAnyMinute = Math.max(...minuteBuckets);
    expect(maxInAnyMinute).toBeLessThan(25);
  });

  it("verifies scripts/smoke-ari-staging.ts exists and contains required staging dorm + 365d ARI + readback + cleanup flow", () => {
    const smokePath = path.join(REPO_ROOT, "scripts", "smoke-ari-staging.ts");
    expect(fs.existsSync(smokePath)).toBe(true);

    const source = fs.readFileSync(smokePath, "utf8");
    expect(source).toContain("APP_ENV");
    expect(source).toContain('"staging"');
    expect(source).toContain("8-Bed Female Dorm");
    expect(source).toContain('room_kind: "dorm"');
    expect(source).toContain("365");
    expect(source).toContain("compressAvailabilityRanges");
    expect(source).toContain("compressRestrictionRanges");
    expect(source).toContain("pushChannexAvailability");
    expect(source).toContain("pushChannexRestrictions");
    expect(source).toContain("2_000");
    expect(source).toContain("verifyAriReadback");
    expect(source).toContain("finally");
    expect(source).toContain("deleteChannexProperty");
  });
});
