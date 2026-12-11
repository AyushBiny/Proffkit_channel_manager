export const IDEMPOTENCY_TTL_SECONDS = 86_400 as const;

export type ChannexRateBucket = "avail" | "restr";

export type CronJobName =
  | "night_audit"
  | "channex_feed_poll"
  | "r2_backup"
  | "nightly_full_sync";

function assertKeySegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`Redis key segment "${label}" must not be empty`);
  }
  return trimmed;
}

/**
 * Canonical Redis key builders enforcing the Proffkit `namespace:sub:id` naming law.
 * Never construct ad-hoc or flat Redis keys outside this module.
 */
export const redisKeys = {
  idempotency(hotelId: string, idempotencyKey: string): string {
    return `idem:${assertKeySegment("hotelId", hotelId)}:${assertKeySegment("idempotencyKey", idempotencyKey)}`;
  },

  staffSessionVersion(userId: string): string {
    return `staff:sv:${assertKeySegment("userId", userId)}`;
  },

  authLockout(identifier: string): string {
    return `auth:lockout:${assertKeySegment("identifier", identifier)}`;
  },

  authOneTimeToken(token: string): string {
    return `auth:ott:${assertKeySegment("token", token)}`;
  },

  channexCircuitAuthHalted(): "chx:circuit:auth_halted" {
    return "chx:circuit:auth_halted";
  },

  channexCooldownGlobal(): "chx:cooldown:global" {
    return "chx:cooldown:global";
  },

  channexCooldownProperty(
    bucket: ChannexRateBucket,
    channexPropertyId: string,
  ): string {
    return `chx:cooldown:prop:${bucket}:${assertKeySegment("channexPropertyId", channexPropertyId)}`;
  },

  channexCooldownPropAvail(channexPropertyId: string): string {
    return `chx:cooldown:prop:avail:${assertKeySegment("channexPropertyId", channexPropertyId)}`;
  },

  channexCooldownPropRestr(channexPropertyId: string): string {
    return `chx:cooldown:prop:restr:${assertKeySegment("channexPropertyId", channexPropertyId)}`;
  },

  channexRateProperty(
    bucket: ChannexRateBucket,
    channexPropertyId: string,
  ): string {
    return `chx:rate:${bucket}:${assertKeySegment("channexPropertyId", channexPropertyId)}`;
  },

  channexRateAvail(channexPropertyId: string): string {
    return `chx:rate:avail:${assertKeySegment("channexPropertyId", channexPropertyId)}`;
  },

  channexRateRestr(channexPropertyId: string): string {
    return `chx:rate:restr:${assertKeySegment("channexPropertyId", channexPropertyId)}`;
  },

  channexRateRoute(bucket: ChannexRateBucket): string {
    return `chx:rate:route:${bucket}`;
  },

  channexRateGlobalMin(): "chx:rate:global:min" {
    return "chx:rate:global:min";
  },

  channexAriLock(bucket: ChannexRateBucket, channexPropertyId: string): string {
    return `chx:lock:ari:${bucket}:${assertKeySegment("channexPropertyId", channexPropertyId)}`;
  },

  cronLock(jobName: CronJobName): string {
    return `cron:lock:${jobName}`;
  },
} as const;
