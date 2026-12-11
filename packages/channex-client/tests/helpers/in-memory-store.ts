import {
  CHANNEX_ARI_FIFO_LOCK_TTL_MS,
  CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN,
  CHANNEX_RATE_LIMIT_PROP_PER_MIN,
  CHANNEX_RATE_LIMIT_ROUTE_PER_MIN,
  CHANNEX_RATE_LIMIT_WINDOW_SECONDS,
  type ChannexAriBucket,
  type ChannexAriSlotLayerCounts,
  type ChannexAriSlotResult,
  type ChannexCooldownScope,
  type ChannexStateStore,
} from "../../src/rate-limit.js";

interface RateWindowState {
  count: number;
  expiresAtMs: number;
}

interface AriLockState {
  token: string;
  expiresAtMs: number;
}

export interface InMemoryChannexStateStoreOptions {
  readonly now?: () => number;
  readonly propLimitPerMin?: number;
  readonly routeLimitPerMin?: number;
  readonly globalLimitPerMin?: number;
  readonly windowSeconds?: number;
}

/**
 * Deterministic, zero-Docker in-memory implementation of `ChannexStateStore`
 * enforcing all 4 Dec 14, 2026 Channex nested rate-limit layers
 * (8/min property avail, 8/min property restr, 240/min route, 500/min global),
 * isolated global vs property cooldown scopes, and token-verified FIFO ARI locks.
 */
export class InMemoryChannexStateStore implements ChannexStateStore {
  private readonly now: () => number;
  private readonly propLimitPerMin: number;
  private readonly routeLimitPerMin: number;
  private readonly globalLimitPerMin: number;
  private readonly windowMs: number;
  private authHalted = false;
  private readonly cooldowns = new Map<string, number>();
  private readonly rateWindows = new Map<string, RateWindowState>();
  private readonly ariLocks = new Map<string, AriLockState>();

  constructor(
    nowOrOptions?: (() => number) | InMemoryChannexStateStoreOptions,
  ) {
    if (typeof nowOrOptions === "function") {
      this.now = nowOrOptions;
      this.propLimitPerMin = CHANNEX_RATE_LIMIT_PROP_PER_MIN;
      this.routeLimitPerMin = CHANNEX_RATE_LIMIT_ROUTE_PER_MIN;
      this.globalLimitPerMin = CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN;
      this.windowMs = CHANNEX_RATE_LIMIT_WINDOW_SECONDS * 1000;
    } else {
      this.now = nowOrOptions?.now ?? (() => Date.now());
      this.propLimitPerMin =
        nowOrOptions?.propLimitPerMin ?? CHANNEX_RATE_LIMIT_PROP_PER_MIN;
      this.routeLimitPerMin =
        nowOrOptions?.routeLimitPerMin ?? CHANNEX_RATE_LIMIT_ROUTE_PER_MIN;
      this.globalLimitPerMin =
        nowOrOptions?.globalLimitPerMin ?? CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN;
      this.windowMs =
        (nowOrOptions?.windowSeconds ?? CHANNEX_RATE_LIMIT_WINDOW_SECONDS) *
        1000;
    }
  }

  private scopeKey(scope: ChannexCooldownScope): string {
    if (scope.kind === "global") {
      return "global";
    }
    return `property:${scope.bucket}:${scope.channexPropertyId}`;
  }

  private lockKey(bucket: ChannexAriBucket, channexPropertyId: string): string {
    return `lock:ari:${bucket}:${channexPropertyId}`;
  }

  private readActiveWindow(
    key: string,
    nowMs: number,
  ): RateWindowState | undefined {
    const existing = this.rateWindows.get(key);
    if (existing === undefined) {
      return undefined;
    }
    if (nowMs >= existing.expiresAtMs) {
      this.rateWindows.delete(key);
      return undefined;
    }
    return existing;
  }

  private incrementWindow(key: string, nowMs: number): RateWindowState {
    const existing = this.readActiveWindow(key, nowMs);
    if (existing === undefined) {
      const fresh: RateWindowState = {
        count: 1,
        expiresAtMs: nowMs + this.windowMs,
      };
      this.rateWindows.set(key, fresh);
      return fresh;
    }
    existing.count += 1;
    return existing;
  }

  async isAuthHalted(): Promise<boolean> {
    return this.authHalted;
  }

  async tripAuthHalted(): Promise<void> {
    this.authHalted = true;
  }

  async getCooldownMs(scope: ChannexCooldownScope): Promise<number> {
    const key = this.scopeKey(scope);
    const expiresAtMs = this.cooldowns.get(key);
    if (expiresAtMs === undefined) {
      return 0;
    }
    const remainingMs = expiresAtMs - this.now();
    if (remainingMs <= 0) {
      this.cooldowns.delete(key);
      return 0;
    }
    return remainingMs;
  }

  async setCooldown(scope: ChannexCooldownScope, ttlMs: number): Promise<void> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return;
    }
    const key = this.scopeKey(scope);
    const candidateExpiresAtMs = this.now() + ttlMs;
    const existingExpiresAtMs = this.cooldowns.get(key) ?? 0;
    if (candidateExpiresAtMs > existingExpiresAtMs) {
      this.cooldowns.set(key, candidateExpiresAtMs);
    }
  }

  async consumeAriSlot(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
  ): Promise<ChannexAriSlotResult> {
    const nowMs = this.now();
    const propKey = `prop:${bucket}:${channexPropertyId}`;
    const routeKey = `route:${bucket}`;
    const globalKey = "global:min";

    const propWin = this.readActiveWindow(propKey, nowMs);
    const routeWin = this.readActiveWindow(routeKey, nowMs);
    const globalWin = this.readActiveWindow(globalKey, nowMs);

    const currentCounts: ChannexAriSlotLayerCounts = {
      propertyCount: propWin?.count ?? 0,
      routeCount: routeWin?.count ?? 0,
      globalCount: globalWin?.count ?? 0,
    };

    if (propWin !== undefined && propWin.count >= this.propLimitPerMin) {
      const ttlMs = Math.max(0, propWin.expiresAtMs - nowMs);
      return {
        allowed: false,
        count: propWin.count,
        ttlMs,
        retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
        blockedLayer: "property",
        propertyCount: currentCounts.propertyCount,
        routeCount: currentCounts.routeCount,
        globalCount: currentCounts.globalCount,
        counts: currentCounts,
      };
    }

    if (routeWin !== undefined && routeWin.count >= this.routeLimitPerMin) {
      const ttlMs = Math.max(0, routeWin.expiresAtMs - nowMs);
      return {
        allowed: false,
        count: routeWin.count,
        ttlMs,
        retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
        blockedLayer: "route",
        propertyCount: currentCounts.propertyCount,
        routeCount: currentCounts.routeCount,
        globalCount: currentCounts.globalCount,
        counts: currentCounts,
      };
    }

    if (globalWin !== undefined && globalWin.count >= this.globalLimitPerMin) {
      const ttlMs = Math.max(0, globalWin.expiresAtMs - nowMs);
      return {
        allowed: false,
        count: globalWin.count,
        ttlMs,
        retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
        blockedLayer: "global",
        propertyCount: currentCounts.propertyCount,
        routeCount: currentCounts.routeCount,
        globalCount: currentCounts.globalCount,
        counts: currentCounts,
      };
    }

    const nextProp = this.incrementWindow(propKey, nowMs);
    const nextRoute = this.incrementWindow(routeKey, nowMs);
    const nextGlobal = this.incrementWindow(globalKey, nowMs);
    const ttlMs = Math.max(0, nextProp.expiresAtMs - nowMs);

    const nextCounts: ChannexAriSlotLayerCounts = {
      propertyCount: nextProp.count,
      routeCount: nextRoute.count,
      globalCount: nextGlobal.count,
    };

    return {
      allowed: true,
      count: nextProp.count,
      ttlMs,
      retryAfterSeconds: 0,
      propertyCount: nextCounts.propertyCount,
      routeCount: nextCounts.routeCount,
      globalCount: nextCounts.globalCount,
      counts: nextCounts,
    };
  }

  async acquireAriLock(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
    token: string,
    ttlMs: number = CHANNEX_ARI_FIFO_LOCK_TTL_MS,
  ): Promise<boolean> {
    if (typeof token !== "string" || token.trim().length === 0) {
      return false;
    }
    const effectiveTtlMs =
      Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.ceil(ttlMs)
        : CHANNEX_ARI_FIFO_LOCK_TTL_MS;
    const nowMs = this.now();
    const key = this.lockKey(bucket, channexPropertyId);
    const existing = this.ariLocks.get(key);

    if (existing !== undefined && existing.expiresAtMs > nowMs) {
      return false;
    }

    this.ariLocks.set(key, {
      token,
      expiresAtMs: nowMs + effectiveTtlMs,
    });
    return true;
  }

  async releaseAriLock(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
    token: string,
  ): Promise<boolean> {
    const nowMs = this.now();
    const key = this.lockKey(bucket, channexPropertyId);
    const existing = this.ariLocks.get(key);

    if (existing === undefined) {
      return false;
    }
    if (existing.expiresAtMs <= nowMs) {
      this.ariLocks.delete(key);
      return false;
    }
    if (existing.token !== token) {
      return false;
    }

    this.ariLocks.delete(key);
    return true;
  }

  reset(): void {
    this.authHalted = false;
    this.cooldowns.clear();
    this.rateWindows.clear();
    this.ariLocks.clear();
  }
}
