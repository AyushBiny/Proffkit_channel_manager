import net from "node:net";
import { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";
import { redisKeys } from "../src/redis-keys.js";
import {
  ARI_FIFO_LOCK_RELEASE_LUA,
  ARI_RATE_LIMIT_LUA,
  RedisChannexStateStore,
  type RedisGovernorClient,
  resolveCooldownRedisKey,
} from "../src/workers/redis-governor.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";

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

/**
 * Deterministic in-memory Redis double implementing the exact atomic Lua semantics
 * of both `ARI_RATE_LIMIT_LUA` (3-key 4-layer check-before-incr) and
 * `ARI_FIFO_LOCK_RELEASE_LUA` (compare-and-delete), plus `GET`, `SET`, `SET PX [NX]`,
 * `PTTL`, and `DEL`.
 */
class InMemoryLuaGovernorRedis {
  private readonly entries = new Map<
    string,
    { value: string; expiresAtMs: number | null }
  >();
  private nowMs = 1_700_000_000_000;

  advanceMs(deltaMs: number): void {
    this.nowMs += deltaMs;
  }

  private getEntry(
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

  async get(key: string): Promise<string | null> {
    return this.getEntry(key)?.value ?? null;
  }

  async set(
    key: string,
    value: string | Buffer | number,
    pxToken?: string,
    pxMs?: number | string,
    nxToken?: string,
  ): Promise<"OK" | null> {
    if (nxToken === "NX" && this.getEntry(key) !== undefined) {
      return null;
    }
    const expiresAtMs =
      pxToken === "PX" && pxMs !== undefined ? this.nowMs + Number(pxMs) : null;
    this.entries.set(key, { value: String(value), expiresAtMs });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.entries.delete(key)) {
        deleted += 1;
      }
    }
    return deleted;
  }

  private readPttlSync(key: string): number {
    const entry = this.getEntry(key);
    if (entry === undefined) {
      return -2;
    }
    if (entry.expiresAtMs === null) {
      return -1;
    }
    return Math.max(0, entry.expiresAtMs - this.nowMs);
  }

  private healTtlSync(key: string, windowSeconds: number): number {
    let pttl = this.readPttlSync(key);
    if (pttl <= 0) {
      const existing = this.getEntry(key);
      if (existing !== undefined) {
        existing.expiresAtMs = this.nowMs + windowSeconds * 1000;
      }
      pttl = windowSeconds * 1000;
    }
    return pttl;
  }

  private incrWithWindowTtlSync(
    key: string,
    windowSeconds: number,
  ): { next: number; pttl: number } {
    const existing = this.getEntry(key);
    const current = existing === undefined ? 0 : Number(existing.value);
    const next = current + 1;
    const prevPttl = this.readPttlSync(key);
    const expiresAtMs =
      next === 1 || prevPttl <= 0
        ? this.nowMs + windowSeconds * 1000
        : (existing?.expiresAtMs ?? this.nowMs + windowSeconds * 1000);
    this.entries.set(key, { value: String(next), expiresAtMs });
    return { next, pttl: Math.max(0, expiresAtMs - this.nowMs) };
  }

  async pttl(key: string): Promise<number> {
    return this.readPttlSync(key);
  }

  async eval(
    script: string,
    numkeys: number,
    ...args: string[]
  ): Promise<unknown> {
    if (script === ARI_FIFO_LOCK_RELEASE_LUA) {
      expect(numkeys).toBe(1);
      const [key, token] = args;
      if (key === undefined || token === undefined) {
        return 0;
      }
      const existing = this.getEntry(key);
      if (existing?.value === token) {
        this.entries.delete(key);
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

    const propCount = Number(this.getEntry(propKey)?.value ?? "0");
    const routeCount = Number(this.getEntry(routeKey)?.value ?? "0");
    const globalCount = Number(this.getEntry(globalKey)?.value ?? "0");

    if (propCount >= propLimit) {
      const pttl = this.healTtlSync(propKey, windowSeconds);
      return [0, 1, propCount, routeCount, globalCount, pttl];
    }
    if (routeCount >= routeLimit) {
      const pttl = this.healTtlSync(routeKey, windowSeconds);
      return [0, 2, propCount, routeCount, globalCount, pttl];
    }
    if (globalCount >= globalLimit) {
      const pttl = this.healTtlSync(globalKey, windowSeconds);
      return [0, 3, propCount, routeCount, globalCount, pttl];
    }

    const propRes = this.incrWithWindowTtlSync(propKey, windowSeconds);
    const routeRes = this.incrWithWindowTtlSync(routeKey, windowSeconds);
    const globalRes = this.incrWithWindowTtlSync(globalKey, windowSeconds);

    const maxPttl = Math.max(propRes.pttl, routeRes.pttl, globalRes.pttl);
    return [1, 0, propRes.next, routeRes.next, globalRes.next, maxPttl];
  }
}

describe("RedisChannexStateStore (4-layer atomic Lua governor & FIFO mutex)", () => {
  it("uses canonical colon-delimited chx:* key builders and atomic Lua scripts", () => {
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('GET', KEYS[1])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('GET', KEYS[2])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('GET', KEYS[3])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('INCR', KEYS[1])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('INCR', KEYS[2])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('INCR', KEYS[3])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('PTTL', KEYS[1])");
    expect(ARI_RATE_LIMIT_LUA).toContain("redis.call('EXPIRE', KEYS[1]");

    expect(ARI_FIFO_LOCK_RELEASE_LUA).toContain('redis.call("get", KEYS[1])');
    expect(ARI_FIFO_LOCK_RELEASE_LUA).toContain('redis.call("del", KEYS[1])');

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
    expect(redisKeys.channexRateRoute("avail")).toBe("chx:rate:route:avail");
    expect(redisKeys.channexRateRoute("restr")).toBe("chx:rate:route:restr");
    expect(redisKeys.channexRateGlobalMin()).toBe("chx:rate:global:min");
    expect(redisKeys.channexAriLock("avail", "prop_A")).toBe(
      "chx:lock:ari:avail:prop_A",
    );

    expect(resolveCooldownRedisKey({ kind: "global" })).toBe(
      "chx:cooldown:global",
    );
    expect(
      resolveCooldownRedisKey({
        kind: "property",
        bucket: "avail",
        channexPropertyId: "prop_A",
      }),
    ).toBe("chx:cooldown:prop:avail:prop_A");
    expect(
      resolveCooldownRedisKey({
        kind: "property",
        bucket: "restr",
        channexPropertyId: "prop_A",
      }),
    ).toBe("chx:cooldown:prop:restr:prop_A");
  });

  it("Layer 1: allows strictly 8 and throttles 4 across 12 parallel calls without over-incrementing prop, route, or global", async () => {
    const fakeRedis = new InMemoryLuaGovernorRedis();
    const store = new RedisChannexStateStore(
      fakeRedis as unknown as RedisGovernorClient,
    );

    const results = await Promise.all(
      Array.from({ length: 12 }, () => store.consumeAriSlot("avail", "prop_A")),
    );

    const allowed = results.filter((r) => r.allowed);
    const throttled = results.filter((r) => !r.allowed);

    expect(allowed).toHaveLength(8);
    expect(throttled).toHaveLength(4);

    // Zero counter pollution on throttled calls across ALL 3 keys
    expect(await fakeRedis.get("chx:rate:avail:prop_A")).toBe("8");
    expect(await fakeRedis.get("chx:rate:route:avail")).toBe("8");
    expect(await fakeRedis.get("chx:rate:global:min")).toBe("8");

    expect(await fakeRedis.pttl("chx:rate:avail:prop_A")).toBe(60_000);
    expect(await fakeRedis.pttl("chx:rate:route:avail")).toBe(60_000);
    expect(await fakeRedis.pttl("chx:rate:global:min")).toBe(60_000);

    for (const r of throttled) {
      expect(r.blockedLayer).toBe("property");
      expect(r.count).toBe(8);
      expect(r.propertyCount).toBe(8);
      expect(r.routeCount).toBe(8);
      expect(r.globalCount).toBe(8);
      expect(r.ttlMs).toBeGreaterThan(0);
      expect(r.ttlMs).toBeLessThanOrEqual(60_000);
      expect(r.retryAfterSeconds).toBe(60);
    }

    // Separate restr bucket and separate property remain unaffected
    const restrSlot = await store.consumeAriSlot("restr", "prop_A");
    expect(restrSlot.allowed).toBe(true);
    expect(restrSlot.count).toBe(1);
    expect(restrSlot.routeCount).toBe(1);
    expect(restrSlot.globalCount).toBe(9);

    const propBSlot = await store.consumeAriSlot("avail", "prop_B");
    expect(propBSlot.allowed).toBe(true);
    expect(propBSlot.count).toBe(1);
    expect(propBSlot.routeCount).toBe(9);
    expect(propBSlot.globalCount).toBe(10);
  });

  it("Layer 2 (Route 240/min): blocks 241st avail call across 31 properties with ZERO increment on property or global", async () => {
    const fakeRedis = new InMemoryLuaGovernorRedis();
    const store = new RedisChannexStateStore(
      fakeRedis as unknown as RedisGovernorClient,
    );

    // 30 distinct properties x 8 calls = 240 allowed avail calls
    for (let p = 1; p <= 30; p += 1) {
      for (let i = 0; i < 8; i += 1) {
        const slot = await store.consumeAriSlot("avail", `prop_${p}`);
        expect(slot.allowed).toBe(true);
      }
    }

    expect(await fakeRedis.get("chx:rate:route:avail")).toBe("240");
    expect(await fakeRedis.get("chx:rate:global:min")).toBe("240");

    // 241st avail call on a brand-new prop_31 must be blocked at route layer with ZERO writes
    const blocked = await store.consumeAriSlot("avail", "prop_31");
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockedLayer).toBe("route");
    expect(blocked.count).toBe(240);
    expect(blocked.propertyCount).toBe(0);
    expect(blocked.routeCount).toBe(240);
    expect(blocked.globalCount).toBe(240);
    expect(blocked.retryAfterSeconds).toBe(60);

    // CRITICAL ATOMICITY: prop_31 was NOT incremented and global stayed at 240
    expect(await fakeRedis.get("chx:rate:avail:prop_31")).toBeNull();
    expect(await fakeRedis.get("chx:rate:route:avail")).toBe("240");
    expect(await fakeRedis.get("chx:rate:global:min")).toBe("240");

    // restr route is isolated from avail route and still passes
    const restrAllowed = await store.consumeAriSlot("restr", "prop_31");
    expect(restrAllowed.allowed).toBe(true);
    expect(restrAllowed.routeCount).toBe(1);
    expect(restrAllowed.globalCount).toBe(241);
  });

  it("Layer 3 (Global 500/min): blocks 501st call atomically without incrementing property or route counters", async () => {
    const fakeRedis = new InMemoryLuaGovernorRedis();
    const store = new RedisChannexStateStore(
      fakeRedis as unknown as RedisGovernorClient,
    );

    // Seed global at 499 with valid 60s TTL
    await fakeRedis.set("chx:rate:global:min", "499", "PX", 45_000);

    // 500th call succeeds
    const slot500 = await store.consumeAriSlot("avail", "prop_global_1");
    expect(slot500.allowed).toBe(true);
    expect(slot500.propertyCount).toBe(1);
    expect(slot500.routeCount).toBe(1);
    expect(slot500.globalCount).toBe(500);

    // 501st call on a brand-new property & restr route is blocked at global layer with ZERO partial increments
    const slot501 = await store.consumeAriSlot("restr", "prop_global_2");
    expect(slot501.allowed).toBe(false);
    expect(slot501.blockedLayer).toBe("global");
    expect(slot501.count).toBe(500);
    expect(slot501.propertyCount).toBe(0);
    expect(slot501.routeCount).toBe(0);
    expect(slot501.globalCount).toBe(500);
    expect(slot501.ttlMs).toBe(45_000);
    expect(slot501.retryAfterSeconds).toBe(45);

    expect(await fakeRedis.get("chx:rate:restr:prop_global_2")).toBeNull();
    expect(await fakeRedis.get("chx:rate:route:restr")).toBeNull();
    expect(await fakeRedis.get("chx:rate:global:min")).toBe("500");
  });

  it("enforces compare-and-delete 30s FIFO lock: acquire, block second owner, reject non-owner release, allow owner release & expiry", async () => {
    const fakeRedis = new InMemoryLuaGovernorRedis();
    const store = new RedisChannexStateStore(
      fakeRedis as unknown as RedisGovernorClient,
    );

    const acquired1 = await store.acquireAriLock("avail", "prop_A", "token-1");
    expect(acquired1).toBe(true);
    expect(await fakeRedis.get("chx:lock:ari:avail:prop_A")).toBe("token-1");
    expect(await fakeRedis.pttl("chx:lock:ari:avail:prop_A")).toBe(30_000);

    // Second worker is blocked on same (bucket, property)
    expect(await store.acquireAriLock("avail", "prop_A", "token-2")).toBe(
      false,
    );

    // Different bucket or different property is isolated
    expect(await store.acquireAriLock("restr", "prop_A", "token-2")).toBe(true);
    expect(await store.acquireAriLock("avail", "prop_B", "token-2")).toBe(true);

    // Non-owner token MUST NOT release lock (compare-and-delete Lua)
    expect(await store.releaseAriLock("avail", "prop_A", "token-2")).toBe(
      false,
    );
    expect(await fakeRedis.get("chx:lock:ari:avail:prop_A")).toBe("token-1");

    // Owner token releases lock cleanly
    expect(await store.releaseAriLock("avail", "prop_A", "token-1")).toBe(true);
    expect(await fakeRedis.get("chx:lock:ari:avail:prop_A")).toBeNull();

    // Double release returns false
    expect(await store.releaseAriLock("avail", "prop_A", "token-1")).toBe(
      false,
    );

    // Expiry allows fresh acquisition after 30s TTL
    expect(
      await store.acquireAriLock("avail", "prop_A", "token-3", 30_000),
    ).toBe(true);
    fakeRedis.advanceMs(30_001);
    expect(await store.releaseAriLock("avail", "prop_A", "token-3")).toBe(
      false,
    );
    expect(await store.acquireAriLock("avail", "prop_A", "token-4")).toBe(true);
  });

  it("isolates avail vs restr vs global cooldowns and persists chx:circuit:auth_halted without TTL", async () => {
    const fakeRedis = new InMemoryLuaGovernorRedis();
    const store = new RedisChannexStateStore(
      fakeRedis as unknown as RedisGovernorClient,
    );

    await store.setCooldown(
      { kind: "property", bucket: "avail", channexPropertyId: "prop_A" },
      13_000,
    );
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "avail",
        channexPropertyId: "prop_A",
      }),
    ).toBe(13_000);
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "restr",
        channexPropertyId: "prop_A",
      }),
    ).toBe(0);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(0);

    await store.setCooldown({ kind: "global" }, 5_000);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(5_000);

    fakeRedis.advanceMs(5_001);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(0);
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "avail",
        channexPropertyId: "prop_A",
      }),
    ).toBe(7_999);

    expect(await store.isAuthHalted()).toBe(false);
    await store.tripAuthHalted();
    expect(await store.isAuthHalted()).toBe(true);
    expect(await fakeRedis.pttl("chx:circuit:auth_halted")).toBe(-1);

    await store.clearAuthHalted();
    expect(await store.isAuthHalted()).toBe(false);
  });

  it("heals missing TTL on saturated property, route, and global rate keys", async () => {
    const fakeRedis = new InMemoryLuaGovernorRedis();
    const store = new RedisChannexStateStore(
      fakeRedis as unknown as RedisGovernorClient,
    );

    await fakeRedis.set("chx:rate:avail:prop_A", "8");
    expect(await fakeRedis.pttl("chx:rate:avail:prop_A")).toBe(-1);

    const propSlot = await store.consumeAriSlot("avail", "prop_A");
    expect(propSlot.allowed).toBe(false);
    expect(propSlot.blockedLayer).toBe("property");
    expect(propSlot.count).toBe(8);
    expect(propSlot.ttlMs).toBe(60_000);
    expect(propSlot.retryAfterSeconds).toBe(60);
    expect(await fakeRedis.pttl("chx:rate:avail:prop_A")).toBe(60_000);

    await fakeRedis.set("chx:rate:route:restr", "240");
    expect(await fakeRedis.pttl("chx:rate:route:restr")).toBe(-1);
    const routeSlot = await store.consumeAriSlot("restr", "prop_B");
    expect(routeSlot.allowed).toBe(false);
    expect(routeSlot.blockedLayer).toBe("route");
    expect(await fakeRedis.pttl("chx:rate:route:restr")).toBe(60_000);

    await fakeRedis.set("chx:rate:global:min", "500");
    expect(await fakeRedis.pttl("chx:rate:global:min")).toBe(-1);
    const globalSlot = await store.consumeAriSlot("avail", "prop_C");
    expect(globalSlot.allowed).toBe(false);
    expect(globalSlot.blockedLayer).toBe("global");
    expect(await fakeRedis.pttl("chx:rate:global:min")).toBe(60_000);
  });
});

describe("RedisChannexStateStore (live Docker Redis 127.0.0.1:6379)", () => {
  const testRunId = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const propA = `prop_A_${testRunId}`;
  const propB = `prop_B_${testRunId}`;

  const keysToCleanup = [
    redisKeys.channexCircuitAuthHalted(),
    redisKeys.channexCooldownGlobal(),
    redisKeys.channexCooldownPropAvail(propA),
    redisKeys.channexCooldownPropRestr(propA),
    redisKeys.channexCooldownPropAvail(propB),
    redisKeys.channexCooldownPropRestr(propB),
    redisKeys.channexRateAvail(propA),
    redisKeys.channexRateRestr(propA),
    redisKeys.channexRateAvail(propB),
    redisKeys.channexRateRestr(propB),
    redisKeys.channexRateRoute("avail"),
    redisKeys.channexRateRoute("restr"),
    redisKeys.channexRateGlobalMin(),
    redisKeys.channexAriLock("avail", propA),
    redisKeys.channexAriLock("restr", propA),
  ];

  let activeRedis: Redis | undefined;

  afterEach(async () => {
    if (activeRedis !== undefined) {
      await activeRedis.del(...keysToCleanup);
      await activeRedis.quit();
      activeRedis = undefined;
    }
  });

  it("enforces atomic 12-parallel 8/4 3-key Lua limit, FIFO lock compare-and-delete, isolated cooldowns & persistent auth_halted against live Redis", async (ctx) => {
    const reachable = await isTcpPortOpen("127.0.0.1", 6379);
    if (!reachable) {
      ctx.skip();
      return;
    }

    const redis = new Redis(REDIS_URL, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3_000,
    });
    activeRedis = redis;
    expect(await redis.ping()).toBe("PONG");
    await redis.del(...keysToCleanup);

    const store = new RedisChannexStateStore(redis);

    // 1. 12 parallel concurrent calls -> strictly 8 allowed, 4 throttled, zero over-increment on route/global
    const results = await Promise.all(
      Array.from({ length: 12 }, () => store.consumeAriSlot("avail", propA)),
    );
    const allowedResults = results.filter((r) => r.allowed);
    const throttledResults = results.filter((r) => !r.allowed);

    expect(allowedResults).toHaveLength(8);
    expect(throttledResults).toHaveLength(4);
    for (const r of throttledResults) {
      expect(r.blockedLayer).toBe("property");
      expect(r.count).toBe(8);
      expect(r.ttlMs).toBeGreaterThan(0);
      expect(r.ttlMs).toBeLessThanOrEqual(60_000);
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }
    expect(await redis.get(redisKeys.channexRateAvail(propA))).toBe("8");
    expect(await redis.get(redisKeys.channexRateRoute("avail"))).toBe("8");
    expect(await redis.get(redisKeys.channexRateGlobalMin())).toBe("8");

    // 2. Compare-and-delete FIFO lock
    expect(await store.acquireAriLock("avail", propA, "owner-A", 30_000)).toBe(
      true,
    );
    expect(await store.acquireAriLock("avail", propA, "owner-B", 30_000)).toBe(
      false,
    );
    expect(await store.releaseAriLock("avail", propA, "owner-B")).toBe(false);
    expect(await store.releaseAriLock("avail", propA, "owner-A")).toBe(true);

    // 3. Bucket & property isolation
    expect((await store.consumeAriSlot("restr", propA)).allowed).toBe(true);
    expect((await store.consumeAriSlot("avail", propB)).allowed).toBe(true);

    // 4. Isolated avail vs restr vs global cooldowns
    await store.setCooldown(
      { kind: "property", bucket: "avail", channexPropertyId: propA },
      13_000,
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

    // 5. Persistent auth_halted circuit breaker (NO TTL)
    await store.tripAuthHalted();
    expect(await store.isAuthHalted()).toBe(true);
    expect(await redis.pttl(redisKeys.channexCircuitAuthHalted())).toBe(-1);
    await store.clearAuthHalted();
    expect(await store.isAuthHalted()).toBe(false);
  });
});
