export const CHANNEX_RATE_LIMIT_PROP_PER_MIN = 8 as const;
export const CHANNEX_RATE_LIMIT_ROUTE_PER_MIN = 240 as const;
export const CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN = 500 as const;
export const CHANNEX_RATE_LIMIT_WINDOW_SECONDS = 60 as const;
export const CHANNEX_ARI_FIFO_LOCK_TTL_MS = 30_000 as const;

export type ChannexAriBucket = "avail" | "restr";

export type ChannexRateLimitLayer = "property" | "route" | "global";

export type ChannexCooldownScope =
  | { readonly kind: "global" }
  | {
      readonly kind: "property";
      readonly bucket: ChannexAriBucket;
      readonly channexPropertyId: string;
    };

export interface ChannexAriSlotLayerCounts {
  readonly propertyCount: number;
  readonly routeCount: number;
  readonly globalCount: number;
}

export interface ChannexAriSlotResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly ttlMs: number;
  readonly retryAfterSeconds: number;
  readonly blockedLayer?: ChannexRateLimitLayer;
  readonly propertyCount?: number;
  readonly routeCount?: number;
  readonly globalCount?: number;
  readonly counts?: ChannexAriSlotLayerCounts;
}

export interface ChannexStateStore {
  isAuthHalted(): Promise<boolean>;
  tripAuthHalted(): Promise<void>;
  getCooldownMs(scope: ChannexCooldownScope): Promise<number>;
  setCooldown(scope: ChannexCooldownScope, ttlMs: number): Promise<void>;
  consumeAriSlot(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
  ): Promise<ChannexAriSlotResult>;
  acquireAriLock?(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
    token: string,
    ttlMs?: number,
  ): Promise<boolean>;
  releaseAriLock?(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
    token: string,
  ): Promise<boolean>;
}

export interface RateLimitHeaderEntry {
  readonly policy: string;
  readonly remaining: number;
  readonly resetSeconds: number;
}

function splitOutsideQuotes(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === undefined) {
      continue;
    }
    if (ch === '"' && input[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').trim();
  }
  return trimmed;
}

function parseNonNegativeInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

/**
 * Dynamically parses every comma-separated policy entry in a Channex `ratelimit` / `RateLimit`
 * header without hardcoding policy names (e.g. `"property-burst-10s";r=1;t=12, "api-key-minute";r=550;t=40`).
 */
export function parseRateLimitHeader(
  headerValue: string | null | undefined,
): RateLimitHeaderEntry[] {
  if (typeof headerValue !== "string" || headerValue.trim().length === 0) {
    return [];
  }

  const entries: RateLimitHeaderEntry[] = [];
  const rawEntries = splitOutsideQuotes(headerValue, ",");

  for (const rawEntry of rawEntries) {
    const trimmedEntry = rawEntry.trim();
    if (trimmedEntry.length === 0) {
      continue;
    }

    const segments = splitOutsideQuotes(trimmedEntry, ";");
    const rawPolicy = segments[0];
    if (rawPolicy === undefined) {
      continue;
    }

    const policy = unquote(rawPolicy);
    if (policy.length === 0) {
      continue;
    }

    let remaining: number | undefined;
    let resetSeconds: number | undefined;

    for (let i = 1; i < segments.length; i += 1) {
      const segment = segments[i]?.trim();
      if (segment === undefined || segment.length === 0) {
        continue;
      }
      const eqIdx = segment.indexOf("=");
      if (eqIdx <= 0) {
        continue;
      }
      const key = segment.slice(0, eqIdx).trim().toLowerCase();
      const rawVal = segment.slice(eqIdx + 1).trim();

      if (key === "r") {
        remaining = parseNonNegativeInt(rawVal);
      } else if (key === "t") {
        resetSeconds = parseNonNegativeInt(rawVal);
      }
    }

    if (remaining !== undefined && resetSeconds !== undefined) {
      entries.push({
        policy,
        remaining,
        resetSeconds,
      });
    }
  }

  return entries;
}

/**
 * Returns `t + 1` for the largest `t` (resetSeconds) among any rate-limit policy entry
 * with `remaining <= 1`, or `0` if all policies are clear.
 */
export function getRequiredCooldownSeconds(
  entries: readonly RateLimitHeaderEntry[],
): number {
  let maxResetSeconds: number | undefined;

  for (const entry of entries) {
    if (entry.remaining <= 1) {
      const reset = Math.max(0, Math.trunc(entry.resetSeconds));
      if (maxResetSeconds === undefined || reset > maxResetSeconds) {
        maxResetSeconds = reset;
      }
    }
  }

  return maxResetSeconds === undefined ? 0 : maxResetSeconds + 1;
}
