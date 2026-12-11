import { createHash } from "node:crypto";
import { getHotelOperationalDate, ValidationError } from "@proffkit/core";
import type { Logger } from "pino";
import {
  type AriSyncDelayQueueLike,
  enqueueAriDirtyBatch,
} from "../workers/ari-sync.worker.js";

export const NIGHTLY_SYNC_WINDOW_START_HOUR = 2 as const;
export const NIGHTLY_SYNC_WINDOW_START_MINUTE = 5 as const;
export const NIGHTLY_SYNC_WINDOW_START_SECONDS =
  NIGHTLY_SYNC_WINDOW_START_HOUR * 3600 + NIGHTLY_SYNC_WINDOW_START_MINUTE * 60; // 02:05:00 local = 7,500s
export const NIGHTLY_SYNC_SPREAD_SECONDS = 3_600 as const;
export const NIGHTLY_SYNC_DEFAULT_TICK_WINDOW_SECONDS = 60 as const;
export const NIGHTLY_SYNC_DEFAULT_HORIZON_DAYS = 365 as const;

const MS_PER_DAY = 86_400_000;

/**
 * Computes a deterministic unsigned 32-bit integer from SHA-256 of `input`
 * using the first 4 digest bytes in big-endian order.
 */
export function sha256ToUint32(input: string): number {
  const digest = createHash("sha256").update(input, "utf8").digest();
  return digest.readUInt32BE(0);
}

/**
 * Computes a uniform per-hotel stagger offset in `[0, 3599]` seconds so
 * hotels spread evenly across `02:05:00`..`03:04:59` local time and never
 * stampede Channex at 02:00 AM sharp.
 */
export function computeNightlySyncOffsetSeconds(hotelId: string): number {
  const trimmed = hotelId.trim();
  if (trimmed.length === 0) {
    throw new ValidationError("hotelId is required for nightly sync offset", {
      hotelId: ["hotelId must be a non-empty string"],
    });
  }
  return sha256ToUint32(trimmed) % NIGHTLY_SYNC_SPREAD_SECONDS;
}

/**
 * Returns the local wall-clock seconds since midnight (`[0, 86399]`) in `hotelTimezone`
 * using standard built-in `Intl.DateTimeFormat` (zero extra dependencies).
 */
export function getHotelLocalTimeOfDaySeconds(
  hotelTimezone: string,
  now: Date | string | number = new Date(),
): number {
  const trimmedTz = hotelTimezone.trim();
  if (trimmedTz.length === 0) {
    throw new ValidationError("Invalid hotel timezone", {
      hotelTimezone: ["Timezone must be a non-empty IANA identifier"],
    });
  }

  const instant = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(instant.getTime())) {
    throw new ValidationError("Invalid reference timestamp", {
      now: ["Reference timestamp could not be parsed"],
    });
  }

  let parts: Intl.DateTimeFormatPart[];
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmedTz,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    parts = formatter.formatToParts(instant);
  } catch (err) {
    throw new ValidationError("Invalid hotel timezone", {
      hotelTimezone: [
        err instanceof Error
          ? err.message
          : `Unsupported timezone: ${trimmedTz}`,
      ],
    });
  }

  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === "hour") {
      hour = Number.parseInt(part.value, 10) % 24;
    } else if (part.type === "minute") {
      minute = Number.parseInt(part.value, 10);
    } else if (part.type === "second") {
      second = Number.parseInt(part.value, 10);
    }
  }

  return hour * 3600 + minute * 60 + second;
}

/**
 * Returns the hotel's deterministic nightly full-sync start second of day
 * (`02:05:00` + `computeNightlySyncOffsetSeconds(hotelId)`, in `[7500, 11099]`).
 */
export function getHotelNightlySyncTargetSeconds(hotelId: string): number {
  return (
    NIGHTLY_SYNC_WINDOW_START_SECONDS + computeNightlySyncOffsetSeconds(hotelId)
  );
}

/**
 * Checks whether `now` falls within the hotel's deterministic nightly full-sync window
 * (`[targetSecondOfDay, targetSecondOfDay + windowDurationSeconds)` in `hotelTimezone`).
 */
export function isHotelInNightlySyncWindow(
  hotelId: string,
  hotelTimezone: string,
  now: Date | string | number = new Date(),
  windowDurationSeconds: number = NIGHTLY_SYNC_DEFAULT_TICK_WINDOW_SECONDS,
): boolean {
  const safeDuration =
    Number.isFinite(windowDurationSeconds) && windowDurationSeconds >= 1
      ? Math.trunc(windowDurationSeconds)
      : NIGHTLY_SYNC_DEFAULT_TICK_WINDOW_SECONDS;

  const currentSeconds = getHotelLocalTimeOfDaySeconds(hotelTimezone, now);
  const targetSeconds = getHotelNightlySyncTargetSeconds(hotelId);

  return (
    currentSeconds >= targetSeconds &&
    currentSeconds < targetSeconds + safeDuration
  );
}

function addDaysToIsoDate(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const baseMs = Date.UTC(year, month - 1, day);
  return new Date(baseMs + deltaDays * MS_PER_DAY).toISOString().slice(0, 10);
}

export interface NightlySyncHotelTarget {
  readonly hotelId: string;
  readonly channexPropertyId: string;
  readonly timezone: string;
}

export interface NightlySyncDedupeStore {
  hasEnqueued(hotelId: string, operationalDate: string): Promise<boolean>;
  markEnqueued(hotelId: string, operationalDate: string): Promise<void>;
}

/**
 * Simple in-memory per-(hotelId, operationalDate) deduplication store for
 * standalone cron runs and unit tests.
 */
export class InMemoryNightlySyncDedupeStore implements NightlySyncDedupeStore {
  private readonly seen = new Set<string>();

  async hasEnqueued(
    hotelId: string,
    operationalDate: string,
  ): Promise<boolean> {
    return this.seen.has(`${hotelId}:${operationalDate}`);
  }

  async markEnqueued(hotelId: string, operationalDate: string): Promise<void> {
    this.seen.add(`${hotelId}:${operationalDate}`);
  }
}

export interface NightlyFullSyncTickOptions {
  readonly hotels: readonly NightlySyncHotelTarget[];
  readonly queue: AriSyncDelayQueueLike;
  readonly now?: Date | string | number;
  readonly windowDurationSeconds?: number;
  readonly horizonDays?: number;
  readonly dedupeStore?: NightlySyncDedupeStore;
  readonly logger?: Logger;
}

export interface NightlyFullSyncTickResult {
  readonly evaluatedHotels: number;
  readonly enqueuedHotels: readonly string[];
  readonly enqueuedJobs: number;
  readonly skippedOutsideWindow: number;
  readonly skippedAlreadyEnqueued: number;
}

/**
 * Evaluates all active hotels on each cron tick, selects hotels currently inside
 * their staggered `02:05`–`03:05` local window, deduplicates per `(hotelId, operationalDate)`,
 * and enqueues 365-day availability + restrictions full ARI sync jobs at `priority: 10`.
 */
export async function runNightlyFullSyncTick(
  options: NightlyFullSyncTickOptions,
): Promise<NightlyFullSyncTickResult> {
  const now = options.now ?? new Date();
  const windowDurationSeconds =
    options.windowDurationSeconds ?? NIGHTLY_SYNC_DEFAULT_TICK_WINDOW_SECONDS;
  const horizonDays = Math.max(
    1,
    Math.trunc(options.horizonDays ?? NIGHTLY_SYNC_DEFAULT_HORIZON_DAYS),
  );

  const enqueuedHotels: string[] = [];
  let enqueuedJobs = 0;
  let skippedOutsideWindow = 0;
  let skippedAlreadyEnqueued = 0;

  for (const hotel of options.hotels) {
    const inWindow = isHotelInNightlySyncWindow(
      hotel.hotelId,
      hotel.timezone,
      now,
      windowDurationSeconds,
    );
    if (!inWindow) {
      skippedOutsideWindow += 1;
      continue;
    }

    const operationalDate = getHotelOperationalDate(hotel.timezone, now);

    if (options.dedupeStore !== undefined) {
      const alreadyEnqueued = await options.dedupeStore.hasEnqueued(
        hotel.hotelId,
        operationalDate,
      );
      if (alreadyEnqueued) {
        skippedAlreadyEnqueued += 1;
        continue;
      }
    }

    const dateFrom = operationalDate;
    const dateTo = addDaysToIsoDate(operationalDate, horizonDays - 1);

    await enqueueAriDirtyBatch(options.queue, {
      hotelId: hotel.hotelId,
      channexPropertyId: hotel.channexPropertyId,
      bucket: "avail",
      lane: "nightly",
      operationalDate,
      dateFrom,
      dateTo,
    });
    await enqueueAriDirtyBatch(options.queue, {
      hotelId: hotel.hotelId,
      channexPropertyId: hotel.channexPropertyId,
      bucket: "restr",
      lane: "nightly",
      operationalDate,
      dateFrom,
      dateTo,
    });

    if (options.dedupeStore !== undefined) {
      await options.dedupeStore.markEnqueued(hotel.hotelId, operationalDate);
    }

    enqueuedHotels.push(hotel.hotelId);
    enqueuedJobs += 2;

    options.logger?.info(
      {
        job: "nightly_full_sync",
        hotelId: hotel.hotelId,
        channexPropertyId: hotel.channexPropertyId,
        operationalDate,
        dateFrom,
        dateTo,
      },
      "Enqueued staggered 365-day nightly full ARI sync",
    );
  }

  return {
    evaluatedHotels: options.hotels.length,
    enqueuedHotels,
    enqueuedJobs,
    skippedOutsideWindow,
    skippedAlreadyEnqueued,
  };
}
