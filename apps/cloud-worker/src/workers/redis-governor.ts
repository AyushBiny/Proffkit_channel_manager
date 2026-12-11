import {
  CHANNEX_ARI_FIFO_LOCK_TTL_MS,
  CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN,
  CHANNEX_RATE_LIMIT_PROP_PER_MIN,
  CHANNEX_RATE_LIMIT_ROUTE_PER_MIN,
  CHANNEX_RATE_LIMIT_WINDOW_SECONDS,
  type ChannexAriBucket,
  type ChannexAriSlotResult,
  type ChannexCooldownScope,
  type ChannexRateLimitLayer,
  type ChannexStateStore,
} from "@proffkit/channex-client";
import type { Redis } from "ioredis";
import { redisKeys } from "../redis-keys.js";

/**
 * Single atomic Redis Lua script enforcing all nested Dec 14, 2026 Channex ARI
 * rate-limit counters in one call with guaranteed 60s TTL:
 *
 * - `KEYS[1]` = `chx:rate:{avail|restr}:{id}` -> limit `ARGV[1]` (default 8/min)
 * - `KEYS[2]` = `chx:rate:route:{avail|restr}` -> limit `ARGV[2]` (default 240/min)
 * - `KEYS[3]` = `chx:rate:global:min` -> limit `ARGV[3]` (default 500/min)
 * - `ARGV[4]` = window seconds (default 60)
 *
 * Atomicity invariant:
 * - Reads ALL 3 counters BEFORE incrementing ANY key.
 * - If ANY layer is already `>= limit`, increments ZERO counters, heals missing TTL
 *   (`PTTL <= 0`) on the blocking key, and returns:
 *   `{ 0, blockedLayerCode (1=property|2=route|3=global), propCount, routeCount, globalCount, retryTtlMs }`.
 * - Only when ALL 3 counters are strictly `< limit` does it `INCR` all 3 keys,
 *   ensuring `EXPIRE key windowSeconds` when count == 1 or `PTTL <= 0`, and returns:
 *   `{ 1, 0, newProp, newRoute, newGlobal, maxPttlMs }`.
 */
export const ARI_RATE_LIMIT_LUA = `
local propCount = tonumber(redis.call('GET', KEYS[1]) or '0')
local routeCount = tonumber(redis.call('GET', KEYS[2]) or '0')
local globalCount = tonumber(redis.call('GET', KEYS[3]) or '0')

local propLimit = tonumber(ARGV[1])
local routeLimit = tonumber(ARGV[2])
local globalLimit = tonumber(ARGV[3])
local windowSeconds = tonumber(ARGV[4])

local function healTtl(key)
  local pttl = redis.call('PTTL', key)
  if pttl <= 0 then
    redis.call('EXPIRE', key, windowSeconds)
    pttl = windowSeconds * 1000
  end
  return pttl
end

if propCount >= propLimit then
  local pttl = redis.call('PTTL', KEYS[1])
  if pttl <= 0 then
    redis.call('EXPIRE', KEYS[1], windowSeconds)
    pttl = windowSeconds * 1000
  end
  return {0, 1, propCount, routeCount, globalCount, pttl}
end

if routeCount >= routeLimit then
  local pttl = healTtl(KEYS[2])
  return {0, 2, propCount, routeCount, globalCount, pttl}
end

if globalCount >= globalLimit then
  local pttl = healTtl(KEYS[3])
  return {0, 3, propCount, routeCount, globalCount, pttl}
end

local newProp = redis.call('INCR', KEYS[1])
local propPttl = redis.call('PTTL', KEYS[1])
if newProp == 1 or propPttl <= 0 then
  redis.call('EXPIRE', KEYS[1], windowSeconds)
  propPttl = windowSeconds * 1000
end

local newRoute = redis.call('INCR', KEYS[2])
local routePttl = redis.call('PTTL', KEYS[2])
if newRoute == 1 or routePttl <= 0 then
  redis.call('EXPIRE', KEYS[2], windowSeconds)
  routePttl = windowSeconds * 1000
end

local newGlobal = redis.call('INCR', KEYS[3])
local globalPttl = redis.call('PTTL', KEYS[3])
if newGlobal == 1 or globalPttl <= 0 then
  redis.call('EXPIRE', KEYS[3], windowSeconds)
  globalPttl = windowSeconds * 1000
end

local maxPttl = propPttl
if routePttl > maxPttl then
  maxPttl = routePttl
end
if globalPttl > maxPttl then
  maxPttl = globalPttl
end

return {1, 0, newProp, newRoute, newGlobal, maxPttl}
`.trim();

/**
 * Atomic compare-and-delete Lua script for releasing a 30s per-(bucket, property)
 * ARI FIFO mutex strictly by its lock owner token. Never uses plain `DEL`.
 */
export const ARI_FIFO_LOCK_RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`.trim();

export interface RedisChannexStateStoreOptions {
  readonly maxPerWindow?: number;
  readonly maxRoutePerWindow?: number;
  readonly maxGlobalPerWindow?: number;
  readonly windowSeconds?: number;
}

export type RedisGovernorClient = Pick<
  Redis,
  "get" | "set" | "del" | "pttl" | "eval"
>;

/**
 * Maps a `ChannexCooldownScope` strictly to its canonical `chx:cooldown:*` Redis key.
 */
export function resolveCooldownRedisKey(scope: ChannexCooldownScope): string {
  if (scope.kind === "global") {
    return redisKeys.channexCooldownGlobal();
  }
  return scope.bucket === "avail"
    ? redisKeys.channexCooldownPropAvail(scope.channexPropertyId)
    : redisKeys.channexCooldownPropRestr(scope.channexPropertyId);
}

function parsePositiveInt(
  label: string,
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function mapBlockedLayerCode(code: number): ChannexRateLimitLayer | undefined {
  if (code === 1) {
    return "property";
  }
  if (code === 2) {
    return "route";
  }
  if (code === 3) {
    return "global";
  }
  return undefined;
}

/**
 * Distributed Redis implementation of `ChannexStateStore` using canonical colon-delimited
 * `chx:*` keys, a single atomic 3-key Lua `EVAL` for 4-layer ARI rate governance
 * (8/min property avail/restr, 240/min route, 500/min global), and compare-and-delete
 * 30s FIFO locks.
 */
export class RedisChannexStateStore implements ChannexStateStore {
  private readonly redis: RedisGovernorClient;
  readonly maxPerWindow: number;
  readonly maxRoutePerWindow: number;
  readonly maxGlobalPerWindow: number;
  readonly windowSeconds: number;

  constructor(
    redis: RedisGovernorClient,
    options: RedisChannexStateStoreOptions = {},
  ) {
    this.redis = redis;
    this.maxPerWindow = parsePositiveInt(
      "maxPerWindow",
      options.maxPerWindow,
      CHANNEX_RATE_LIMIT_PROP_PER_MIN,
    );
    this.maxRoutePerWindow = parsePositiveInt(
      "maxRoutePerWindow",
      options.maxRoutePerWindow,
      CHANNEX_RATE_LIMIT_ROUTE_PER_MIN,
    );
    this.maxGlobalPerWindow = parsePositiveInt(
      "maxGlobalPerWindow",
      options.maxGlobalPerWindow,
      CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN,
    );
    this.windowSeconds = parsePositiveInt(
      "windowSeconds",
      options.windowSeconds,
      CHANNEX_RATE_LIMIT_WINDOW_SECONDS,
    );
  }

  async isAuthHalted(): Promise<boolean> {
    const value = await this.redis.get(redisKeys.channexCircuitAuthHalted());
    return value === "1";
  }

  async tripAuthHalted(): Promise<void> {
    // Persistent without TTL: requires explicit operator clearance after key rotation.
    await this.redis.set(redisKeys.channexCircuitAuthHalted(), "1");
  }

  async clearAuthHalted(): Promise<void> {
    await this.redis.del(redisKeys.channexCircuitAuthHalted());
  }

  async getCooldownMs(scope: ChannexCooldownScope): Promise<number> {
    const key = resolveCooldownRedisKey(scope);
    const pttl = await this.redis.pttl(key);
    return Math.max(pttl, 0);
  }

  async setCooldown(scope: ChannexCooldownScope, ttlMs: number): Promise<void> {
    const key = resolveCooldownRedisKey(scope);
    const px = Math.max(1, Math.ceil(ttlMs));
    await this.redis.set(key, "1", "PX", px);
  }

  async consumeAriSlot(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
  ): Promise<ChannexAriSlotResult> {
    const propKey = redisKeys.channexRateProperty(bucket, channexPropertyId);
    const routeKey = redisKeys.channexRateRoute(bucket);
    const globalKey = redisKeys.channexRateGlobalMin();

    const raw = await this.redis.eval(
      ARI_RATE_LIMIT_LUA,
      3,
      propKey,
      routeKey,
      globalKey,
      String(this.maxPerWindow),
      String(this.maxRoutePerWindow),
      String(this.maxGlobalPerWindow),
      String(this.windowSeconds),
    );

    if (!Array.isArray(raw) || raw.length < 6) {
      throw new Error(
        `Unexpected Redis Lua response for ARI rate limit on key "${propKey}"`,
      );
    }

    const allowedFlag = Number(raw[0]);
    const blockedLayerCode = Number(raw[1]);
    const rawPropCount = Number(raw[2]);
    const rawRouteCount = Number(raw[3]);
    const rawGlobalCount = Number(raw[4]);
    const rawPttl = Number(raw[5]);

    const allowed = allowedFlag === 1;
    const propertyCount = Number.isFinite(rawPropCount) ? rawPropCount : 0;
    const routeCount = Number.isFinite(rawRouteCount) ? rawRouteCount : 0;
    const globalCount = Number.isFinite(rawGlobalCount) ? rawGlobalCount : 0;
    const ttlMs = Number.isFinite(rawPttl) && rawPttl > 0 ? rawPttl : 0;
    const blockedLayer = allowed
      ? undefined
      : mapBlockedLayerCode(blockedLayerCode);

    const effectiveCount =
      blockedLayer === "route"
        ? routeCount
        : blockedLayer === "global"
          ? globalCount
          : propertyCount;

    return {
      allowed,
      count: effectiveCount,
      ttlMs,
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(ttlMs / 1000)),
      ...(blockedLayer !== undefined ? { blockedLayer } : {}),
      propertyCount,
      routeCount,
      globalCount,
      counts: {
        propertyCount,
        routeCount,
        globalCount,
      },
    };
  }

  /**
   * Acquires a per-(bucket, channexPropertyId) 30s FIFO mutex via atomic `SET ... PX <ttlMs> NX`.
   */
  async acquireAriLock(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
    token: string,
    ttlMs: number = CHANNEX_ARI_FIFO_LOCK_TTL_MS,
  ): Promise<boolean> {
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      throw new Error("ARI FIFO lock token must not be empty");
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("ARI FIFO lock ttlMs must be a positive number");
    }
    const px = Math.max(1, Math.ceil(ttlMs));
    const key = redisKeys.channexAriLock(bucket, channexPropertyId);
    const result = await this.redis.set(key, trimmedToken, "PX", px, "NX");
    return result === "OK";
  }

  /**
   * Releases a per-(bucket, channexPropertyId) FIFO mutex via atomic compare-and-delete Lua.
   * Returns `true` strictly when deleted by the owning token, `false` otherwise.
   */
  async releaseAriLock(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
    token: string,
  ): Promise<boolean> {
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      return false;
    }
    const key = redisKeys.channexAriLock(bucket, channexPropertyId);
    const deleted = await this.redis.eval(
      ARI_FIFO_LOCK_RELEASE_LUA,
      1,
      key,
      trimmedToken,
    );
    return Number(deleted) === 1;
  }
}
