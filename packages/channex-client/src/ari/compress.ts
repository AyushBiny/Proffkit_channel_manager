import { ValidationError } from "@proffkit/core";
import {
  ALL_CHANNEX_WEEKDAYS,
  type ChannexAvailabilityUpdate,
  type ChannexPerPersonRateItem,
  type ChannexRestrictionUpdate,
  type ChannexWeekday,
  isValidAriIsoDate,
  WRITABLE_RESTRICTION_KEYS,
} from "./schemas.js";

export const MAX_ARI_VALUES_PER_REQUEST = 2_000 as const;
export const MAX_ARI_BYTES = 2_097_152 as const; // 2 MiB

const MS_PER_DAY = 86_400_000;
const UTC_DAY_TO_CHANNEX_WEEKDAY: readonly ChannexWeekday[] = [
  "su",
  "mo",
  "tu",
  "we",
  "th",
  "fr",
  "sa",
];
const MAX_EXPANDABLE_RANGE_DAYS = 1_100;
const ENVELOPE_BYTES = 13; // '{"values":[' (11) + ']}' (2)

const UTF8_ENCODER = new TextEncoder();

function isoDateToDayNumber(date: string, fieldName = "date"): number {
  if (!isValidAriIsoDate(date)) {
    throw new ValidationError("Invalid ISO date for ARI compression", {
      [fieldName]: [`"${date}" is not a valid YYYY-MM-DD calendar date`],
    });
  }
  const parts = date.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_DAY);
}

function dayNumberToIsoDate(dayNum: number): string {
  return new Date(dayNum * MS_PER_DAY).toISOString().slice(0, 10);
}

function dayNumberToChannexWeekday(dayNum: number): ChannexWeekday {
  const utcDay = new Date(dayNum * MS_PER_DAY).getUTCDay();
  const mapped = UTC_DAY_TO_CHANNEX_WEEKDAY[utcDay];
  return mapped ?? "mo";
}

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 1. Availability Run-Length Range Compression
// ---------------------------------------------------------------------------

/**
 * Pure run-length range merger for Channex Availability updates.
 * Sorts by `(property_id, room_type_id, date)` and merges consecutive calendar days
 * with identical `availability` into `{ date_from, date_to, availability }`
 * (or single `{ date, availability }` for isolated 1-day runs).
 */
export function compressAvailabilityRanges(
  dailyValues: readonly ChannexAvailabilityUpdate[],
): ChannexAvailabilityUpdate[] {
  if (dailyValues.length === 0) {
    return [];
  }

  // Group by (property_id, room_type_id) -> Map<dayNum, availability>
  const groups = new Map<
    string,
    {
      property_id: string;
      room_type_id: string;
      days: Map<number, number>;
    }
  >();

  for (const item of dailyValues) {
    const groupKey = `${item.property_id}\u0000${item.room_type_id}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = {
        property_id: item.property_id,
        room_type_id: item.room_type_id,
        days: new Map<number, number>(),
      };
      groups.set(groupKey, group);
    }

    if (item.date !== undefined) {
      const dayNum = isoDateToDayNumber(item.date, "date");
      group.days.set(dayNum, item.availability);
    } else if (item.date_from !== undefined && item.date_to !== undefined) {
      const startDay = isoDateToDayNumber(item.date_from, "date_from");
      const endDay = isoDateToDayNumber(item.date_to, "date_to");
      if (startDay > endDay) {
        throw new ValidationError("Invalid availability date range", {
          date_from: [
            `date_from (${item.date_from}) must be <= date_to (${item.date_to})`,
          ],
        });
      }
      if (endDay - startDay + 1 > MAX_EXPANDABLE_RANGE_DAYS) {
        throw new ValidationError(
          "Availability range exceeds compression cap",
          {
            date_to: [
              `Date range spans more than ${MAX_EXPANDABLE_RANGE_DAYS} days`,
            ],
          },
        );
      }
      for (let d = startDay; d <= endDay; d += 1) {
        group.days.set(d, item.availability);
      }
    }
  }

  const sortedGroups = [...groups.values()].sort((a, b) => {
    const propCmp = compareStrings(a.property_id, b.property_id);
    if (propCmp !== 0) {
      return propCmp;
    }
    return compareStrings(a.room_type_id, b.room_type_id);
  });

  const compressed: ChannexAvailabilityUpdate[] = [];

  for (const group of sortedGroups) {
    const sortedDayNums = [...group.days.keys()].sort((a, b) => a - b);
    if (sortedDayNums.length === 0) {
      continue;
    }

    const firstDay = sortedDayNums[0];
    if (firstDay === undefined) {
      continue;
    }
    const firstAvail = group.days.get(firstDay);
    if (firstAvail === undefined) {
      continue;
    }

    let runStart = firstDay;
    let runEnd = firstDay;
    let runAvail = firstAvail;

    const flushRun = (): void => {
      if (runStart === runEnd) {
        compressed.push({
          property_id: group.property_id,
          room_type_id: group.room_type_id,
          date: dayNumberToIsoDate(runStart),
          availability: runAvail,
        });
      } else {
        compressed.push({
          property_id: group.property_id,
          room_type_id: group.room_type_id,
          date_from: dayNumberToIsoDate(runStart),
          date_to: dayNumberToIsoDate(runEnd),
          availability: runAvail,
        });
      }
    };

    for (let i = 1; i < sortedDayNums.length; i += 1) {
      const dayNum = sortedDayNums[i];
      if (dayNum === undefined) {
        continue;
      }
      const avail = group.days.get(dayNum);
      if (avail === undefined) {
        continue;
      }

      if (dayNum === runEnd + 1 && avail === runAvail) {
        runEnd = dayNum;
      } else {
        flushRun();
        runStart = dayNum;
        runEnd = dayNum;
        runAvail = avail;
      }
    }

    flushRun();
  }

  return compressed;
}

// ---------------------------------------------------------------------------
// 2. Restriction Run-Length & Last-Win Weekday/Weekend Layering Compression
// ---------------------------------------------------------------------------

interface RestrictionPayloadFields {
  readonly rate?: string;
  readonly rates?: ChannexPerPersonRateItem[];
  readonly stop_sell?: boolean;
  readonly closed_to_arrival?: boolean;
  readonly closed_to_departure?: boolean;
  readonly min_stay_arrival?: number;
  readonly min_stay_through?: number;
  readonly max_stay?: number;
  readonly max_sell?: number | null;
  readonly availability_offset?: number;
}

interface DailyRestrictionEntry {
  readonly dayNum: number;
  readonly weekday: ChannexWeekday;
  readonly payload: RestrictionPayloadFields;
  readonly fingerprint: string;
  readonly keys: readonly string[];
}

function extractCanonicalPayload(source: RestrictionPayloadFields): {
  payload: RestrictionPayloadFields;
  fingerprint: string;
  keys: readonly string[];
} {
  const payload: Record<string, unknown> = {};
  const keys: string[] = [];

  for (const key of WRITABLE_RESTRICTION_KEYS) {
    const val = source[key];
    if (val === undefined) {
      continue;
    }
    if (key === "rates" && Array.isArray(val)) {
      const sortedRates = [...val]
        .map((r) => ({ occupancy: r.occupancy, rate: r.rate }))
        .sort((a, b) => a.occupancy - b.occupancy);
      payload.rates = sortedRates;
      keys.push(key);
    } else {
      payload[key] = val;
      keys.push(key);
    }
  }

  return {
    payload: payload as RestrictionPayloadFields,
    fingerprint: JSON.stringify(payload),
    keys,
  };
}

function hasAllKeys(
  supersetKeys: readonly string[],
  requiredKeys: readonly string[],
): boolean {
  for (const req of requiredKeys) {
    if (!supersetKeys.includes(req)) {
      return false;
    }
  }
  return true;
}

function buildNaiveRestrictionRuns(
  propertyId: string,
  ratePlanId: string,
  entries: readonly DailyRestrictionEntry[],
): ChannexRestrictionUpdate[] {
  if (entries.length === 0) {
    return [];
  }

  const first = entries[0];
  if (first === undefined) {
    return [];
  }

  const result: ChannexRestrictionUpdate[] = [];
  let runStart = first.dayNum;
  let runEnd = first.dayNum;
  let runFingerprint = first.fingerprint;
  let runPayload = first.payload;

  const flushRun = (): void => {
    if (runStart === runEnd) {
      result.push({
        property_id: propertyId,
        rate_plan_id: ratePlanId,
        date: dayNumberToIsoDate(runStart),
        ...runPayload,
      });
    } else {
      result.push({
        property_id: propertyId,
        rate_plan_id: ratePlanId,
        date_from: dayNumberToIsoDate(runStart),
        date_to: dayNumberToIsoDate(runEnd),
        ...runPayload,
      });
    }
  };

  for (let i = 1; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry === undefined) {
      continue;
    }
    if (entry.dayNum === runEnd + 1 && entry.fingerprint === runFingerprint) {
      runEnd = entry.dayNum;
    } else {
      flushRun();
      runStart = entry.dayNum;
      runEnd = entry.dayNum;
      runFingerprint = entry.fingerprint;
      runPayload = entry.payload;
    }
  }

  flushRun();
  return result;
}

/**
 * Attempts Last-Win weekday/weekend layering on a single contiguous span:
 * - Layer 1: Full `date_from..date_to` with the dominant base payload (all weekdays).
 * - Layer 2..k: Full `date_from..date_to` with `days: [...]` for each non-base weekday override.
 * - Layer k+1..: Run-length compressed exception dates (emitted last so Channex Last-Win overwrites).
 *
 * Returns `null` if the patch-key superset invariant does not hold or if layering is not smaller.
 */
function tryBuildLastWinLayeredSpan(
  propertyId: string,
  ratePlanId: string,
  span: readonly DailyRestrictionEntry[],
): ChannexRestrictionUpdate[] | null {
  if (span.length < 2) {
    return null;
  }

  const first = span[0];
  const last = span[span.length - 1];
  if (first === undefined || last === undefined) {
    return null;
  }

  // Count payload frequencies per weekday
  const perWeekdayCounts = new Map<
    ChannexWeekday,
    Map<
      string,
      {
        count: number;
        payload: RestrictionPayloadFields;
        keys: readonly string[];
      }
    >
  >();

  for (const entry of span) {
    let countsForDay = perWeekdayCounts.get(entry.weekday);
    if (countsForDay === undefined) {
      countsForDay = new Map();
      perWeekdayCounts.set(entry.weekday, countsForDay);
    }
    const prev = countsForDay.get(entry.fingerprint);
    if (prev === undefined) {
      countsForDay.set(entry.fingerprint, {
        count: 1,
        payload: entry.payload,
        keys: entry.keys,
      });
    } else {
      prev.count += 1;
    }
  }

  // Determine the mode (majority) payload for each present weekday
  const modeByWeekday = new Map<
    ChannexWeekday,
    {
      fingerprint: string;
      payload: RestrictionPayloadFields;
      keys: readonly string[];
      dayCount: number;
    }
  >();

  for (const weekday of ALL_CHANNEX_WEEKDAYS) {
    const countsForDay = perWeekdayCounts.get(weekday);
    if (countsForDay === undefined) {
      continue;
    }
    let bestFp: string | undefined;
    let bestCount = -1;
    let bestPayload: RestrictionPayloadFields | undefined;
    let bestKeys: readonly string[] = [];

    for (const [fp, stats] of countsForDay.entries()) {
      if (
        stats.count > bestCount ||
        (stats.count === bestCount && bestFp !== undefined && fp < bestFp)
      ) {
        bestFp = fp;
        bestCount = stats.count;
        bestPayload = stats.payload;
        bestKeys = stats.keys;
      }
    }

    if (bestFp !== undefined && bestPayload !== undefined) {
      modeByWeekday.set(weekday, {
        fingerprint: bestFp,
        payload: bestPayload,
        keys: bestKeys,
        dayCount: bestCount,
      });
    }
  }

  // Group weekdays sharing the same mode payload
  const modeGroups = new Map<
    string,
    {
      fingerprint: string;
      payload: RestrictionPayloadFields;
      keys: readonly string[];
      weekdays: ChannexWeekday[];
      totalModeDays: number;
    }
  >();

  for (const weekday of ALL_CHANNEX_WEEKDAYS) {
    const mode = modeByWeekday.get(weekday);
    if (mode === undefined) {
      continue;
    }
    const existing = modeGroups.get(mode.fingerprint);
    if (existing === undefined) {
      modeGroups.set(mode.fingerprint, {
        fingerprint: mode.fingerprint,
        payload: mode.payload,
        keys: mode.keys,
        weekdays: [weekday],
        totalModeDays: mode.dayCount,
      });
    } else {
      existing.weekdays.push(weekday);
      existing.totalModeDays += mode.dayCount;
    }
  }

  if (modeGroups.size === 0) {
    return null;
  }

  // Choose base group: highest totalModeDays (tie-break by weekday count, then fingerprint)
  const orderedGroups = [...modeGroups.values()].sort((a, b) => {
    if (b.totalModeDays !== a.totalModeDays) {
      return b.totalModeDays - a.totalModeDays;
    }
    if (b.weekdays.length !== a.weekdays.length) {
      return b.weekdays.length - a.weekdays.length;
    }
    return compareStrings(a.fingerprint, b.fingerprint);
  });

  const baseGroup = orderedGroups[0];
  if (baseGroup === undefined) {
    return null;
  }

  const overrideGroups = orderedGroups.slice(1);

  // Verify Channex Last-Win patch superset invariant on all override layers
  for (const override of overrideGroups) {
    if (!hasAllKeys(override.keys, baseGroup.keys)) {
      return null;
    }
  }

  // Collect exception dates that differ from their weekday's mode payload
  const exceptions: DailyRestrictionEntry[] = [];
  for (const entry of span) {
    const mode = modeByWeekday.get(entry.weekday);
    if (mode !== undefined && entry.fingerprint !== mode.fingerprint) {
      if (
        !hasAllKeys(entry.keys, baseGroup.keys) ||
        !hasAllKeys(entry.keys, mode.keys)
      ) {
        return null;
      }
      exceptions.push(entry);
    }
  }

  const dateFrom = dayNumberToIsoDate(first.dayNum);
  const dateTo = dayNumberToIsoDate(last.dayNum);

  const layered: ChannexRestrictionUpdate[] = [
    {
      property_id: propertyId,
      rate_plan_id: ratePlanId,
      date_from: dateFrom,
      date_to: dateTo,
      ...baseGroup.payload,
    },
  ];

  // Deterministic ordering of override layers by first weekday index
  const sortedOverrides = [...overrideGroups].sort((a, b) => {
    const aIdx = ALL_CHANNEX_WEEKDAYS.indexOf(a.weekdays[0] ?? "mo");
    const bIdx = ALL_CHANNEX_WEEKDAYS.indexOf(b.weekdays[0] ?? "mo");
    return aIdx - bIdx;
  });

  for (const override of sortedOverrides) {
    layered.push({
      property_id: propertyId,
      rate_plan_id: ratePlanId,
      date_from: dateFrom,
      date_to: dateTo,
      days: [...override.weekdays],
      ...override.payload,
    });
  }

  if (exceptions.length > 0) {
    const exceptionRuns = buildNaiveRestrictionRuns(
      propertyId,
      ratePlanId,
      exceptions,
    );
    layered.push(...exceptionRuns);
  }

  return layered;
}

/**
 * Pure run-length range merger + Last-Win weekday/weekend layer compressor for
 * Channex Restriction updates.
 *
 * When a contiguous calendar span follows a repeating weekly pattern (e.g. uniform
 * weekday base + uniform weekend `["fr", "sa"]` or `["sa", "su"]` override), emits
 * Layer 1 (full `date_from..date_to` base) followed by Layer 2 (`date_from..date_to`
 * with `days: [...]`) instead of 104+ split runs.
 */
export function compressRestrictionRanges(
  dailyValues: readonly ChannexRestrictionUpdate[],
): ChannexRestrictionUpdate[] {
  if (dailyValues.length === 0) {
    return [];
  }

  const groups = new Map<
    string,
    {
      property_id: string;
      rate_plan_id: string;
      days: Map<number, RestrictionPayloadFields>;
    }
  >();

  for (const item of dailyValues) {
    const groupKey = `${item.property_id}\u0000${item.rate_plan_id}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = {
        property_id: item.property_id,
        rate_plan_id: item.rate_plan_id,
        days: new Map<number, RestrictionPayloadFields>(),
      };
      groups.set(groupKey, group);
    }

    const { payload: incomingPayload } = extractCanonicalPayload(item);
    const dayFilter =
      item.days !== undefined && item.days.length > 0
        ? new Set<ChannexWeekday>(item.days)
        : undefined;

    const mergeDay = (dayNum: number): void => {
      if (
        dayFilter !== undefined &&
        !dayFilter.has(dayNumberToChannexWeekday(dayNum))
      ) {
        return;
      }
      const existing = group.days.get(dayNum);
      group.days.set(
        dayNum,
        existing === undefined
          ? incomingPayload
          : { ...existing, ...incomingPayload },
      );
    };

    if (item.date !== undefined) {
      mergeDay(isoDateToDayNumber(item.date, "date"));
    } else if (item.date_from !== undefined && item.date_to !== undefined) {
      const startDay = isoDateToDayNumber(item.date_from, "date_from");
      const endDay = isoDateToDayNumber(item.date_to, "date_to");
      if (startDay > endDay) {
        throw new ValidationError("Invalid restriction date range", {
          date_from: [
            `date_from (${item.date_from}) must be <= date_to (${item.date_to})`,
          ],
        });
      }
      if (endDay - startDay + 1 > MAX_EXPANDABLE_RANGE_DAYS) {
        throw new ValidationError("Restriction range exceeds compression cap", {
          date_to: [
            `Date range spans more than ${MAX_EXPANDABLE_RANGE_DAYS} days`,
          ],
        });
      }
      for (let d = startDay; d <= endDay; d += 1) {
        mergeDay(d);
      }
    }
  }

  const sortedGroups = [...groups.values()].sort((a, b) => {
    const propCmp = compareStrings(a.property_id, b.property_id);
    if (propCmp !== 0) {
      return propCmp;
    }
    return compareStrings(a.rate_plan_id, b.rate_plan_id);
  });

  const compressed: ChannexRestrictionUpdate[] = [];

  for (const group of sortedGroups) {
    const sortedDayNums = [...group.days.keys()].sort((a, b) => a - b);
    if (sortedDayNums.length === 0) {
      continue;
    }

    // Split into contiguous calendar spans
    const spans: DailyRestrictionEntry[][] = [];
    let currentSpan: DailyRestrictionEntry[] = [];

    for (const dayNum of sortedDayNums) {
      const rawPayload = group.days.get(dayNum);
      if (rawPayload === undefined) {
        continue;
      }
      const canonical = extractCanonicalPayload(rawPayload);
      const entry: DailyRestrictionEntry = {
        dayNum,
        weekday: dayNumberToChannexWeekday(dayNum),
        payload: canonical.payload,
        fingerprint: canonical.fingerprint,
        keys: canonical.keys,
      };

      const prev = currentSpan[currentSpan.length - 1];
      if (prev === undefined || dayNum === prev.dayNum + 1) {
        currentSpan.push(entry);
      } else {
        spans.push(currentSpan);
        currentSpan = [entry];
      }
    }
    if (currentSpan.length > 0) {
      spans.push(currentSpan);
    }

    for (const span of spans) {
      const naiveRuns = buildNaiveRestrictionRuns(
        group.property_id,
        group.rate_plan_id,
        span,
      );
      const layered = tryBuildLastWinLayeredSpan(
        group.property_id,
        group.rate_plan_id,
        span,
      );

      if (layered !== null && layered.length < naiveRuns.length) {
        compressed.push(...layered);
      } else {
        compressed.push(...naiveRuns);
      }
    }
  }

  return compressed;
}

// ---------------------------------------------------------------------------
// 3. Dual-Guard Chunker (<= 2,000 items AND strictly < 2 MiB UTF-8 JSON bytes)
// ---------------------------------------------------------------------------

export interface ChunkAriValuesOptions {
  readonly maxValues?: number;
  readonly maxBytes?: number;
}

/**
 * Splits an array of ARI values into chunks satisfying BOTH:
 * - `chunk.length <= maxValues` (default `MAX_ARI_VALUES_PER_REQUEST` = 2,000)
 * - UTF-8 byte size of `JSON.stringify({ values: chunk })` is strictly `< maxBytes`
 *   (default `MAX_ARI_BYTES` = 2,097,152 bytes = 2 MiB).
 */
export function chunkAriValues<T>(
  values: readonly T[],
  options: ChunkAriValuesOptions = {},
): T[][] {
  const maxValues = options.maxValues ?? MAX_ARI_VALUES_PER_REQUEST;
  const maxBytes = options.maxBytes ?? MAX_ARI_BYTES;

  if (!Number.isSafeInteger(maxValues) || maxValues < 1) {
    throw new ValidationError("Invalid maxValues chunk limit", {
      maxValues: ["maxValues must be a positive integer >= 1"],
    });
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= ENVELOPE_BYTES + 2) {
    throw new ValidationError("Invalid maxBytes chunk limit", {
      maxBytes: [`maxBytes must be an integer > ${ENVELOPE_BYTES + 2}`],
    });
  }

  if (values.length === 0) {
    return [];
  }

  const chunks: T[][] = [];
  let currentChunk: T[] = [];
  let currentBytes = ENVELOPE_BYTES;

  for (let i = 0; i < values.length; i += 1) {
    const item = values[i];
    if (item === undefined) {
      continue;
    }

    const serialized = JSON.stringify(item);
    const itemBytes = UTF8_ENCODER.encode(serialized).byteLength;

    if (ENVELOPE_BYTES + itemBytes >= maxBytes) {
      throw new ValidationError(
        "Single ARI value exceeds maximum request byte size",
        {
          [`values.${i}`]: [
            `Serialized item (${ENVELOPE_BYTES + itemBytes} bytes with envelope) must be strictly less than ${maxBytes} bytes`,
          ],
        },
      );
    }

    const projectedBytes =
      currentChunk.length === 0
        ? ENVELOPE_BYTES + itemBytes
        : currentBytes + 1 + itemBytes;

    if (currentChunk.length >= maxValues || projectedBytes >= maxBytes) {
      chunks.push(currentChunk);
      currentChunk = [item];
      currentBytes = ENVELOPE_BYTES + itemBytes;
    } else {
      currentChunk.push(item);
      currentBytes = projectedBytes;
    }
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}
