import { ValidationError } from "@proffkit/core";
import type { ChannexHttpClient } from "../http.js";
import { compareAriUnsignedDecimals, isValidAriIsoDate } from "./schemas.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyParam(value: string, fieldName: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) {
    throw new ValidationError(`Invalid ${fieldName}`, {
      [fieldName]: [`${fieldName} must be a non-empty string`],
    });
  }
  return trimmed;
}

function assertValidDateWindow(dateFrom: string, dateTo: string): void {
  if (!isValidAriIsoDate(dateFrom)) {
    throw new ValidationError("Invalid readback dateFrom", {
      dateFrom: [`"${dateFrom}" is not a valid YYYY-MM-DD calendar date`],
    });
  }
  if (!isValidAriIsoDate(dateTo)) {
    throw new ValidationError("Invalid readback dateTo", {
      dateTo: [`"${dateTo}" is not a valid YYYY-MM-DD calendar date`],
    });
  }
  if (dateFrom > dateTo) {
    throw new ValidationError("Invalid readback date range", {
      dateFrom: [`dateFrom (${dateFrom}) must be <= dateTo (${dateTo})`],
    });
  }
}

// ---------------------------------------------------------------------------
// 1. GET /api/v1/availability
// ---------------------------------------------------------------------------

export interface ReadChannexAvailabilityParams {
  readonly propertyId: string;
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly roomTypeId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ReadChannexAvailabilityResult {
  readonly propertyId: string;
  readonly data: Record<string, Record<string, number>>;
  readonly isEmpty: boolean;
  readonly raw: unknown;
}

export async function readChannexAvailability(
  client: ChannexHttpClient,
  params: ReadChannexAvailabilityParams,
): Promise<ReadChannexAvailabilityResult> {
  const propertyId = assertNonEmptyParam(params.propertyId, "propertyId");
  assertValidDateWindow(params.dateFrom, params.dateTo);

  let path = `/api/v1/availability?filter[property_id]=${encodeURIComponent(propertyId)}&filter[date][gte]=${params.dateFrom}&filter[date][lte]=${params.dateTo}`;
  if (params.roomTypeId !== undefined) {
    const roomTypeId = assertNonEmptyParam(params.roomTypeId, "roomTypeId");
    path += `&filter[room_type_id]=${encodeURIComponent(roomTypeId)}`;
  }

  const response = await client.get<unknown>(path, {
    channexPropertyId: propertyId,
    routeErrors: true,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
  });

  const rawData = isRecord(response.data) ? response.data.data : undefined;
  const data = isRecord(rawData)
    ? (rawData as Record<string, Record<string, number>>)
    : {};

  return {
    propertyId,
    data,
    isEmpty: Object.keys(data).length === 0,
    raw: response.data,
  };
}

// ---------------------------------------------------------------------------
// 2. GET /api/v1/restrictions
// ---------------------------------------------------------------------------

export interface ReadChannexRestrictionsParams {
  readonly propertyId: string;
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly restrictions: string | readonly string[];
  readonly ratePlanId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ReadChannexRestrictionsResult {
  readonly propertyId: string;
  readonly data: Record<string, Record<string, Record<string, unknown>>>;
  readonly isEmpty: boolean;
  readonly raw: unknown;
}

export async function readChannexRestrictions(
  client: ChannexHttpClient,
  params: ReadChannexRestrictionsParams,
): Promise<ReadChannexRestrictionsResult> {
  const propertyId = assertNonEmptyParam(params.propertyId, "propertyId");
  assertValidDateWindow(params.dateFrom, params.dateTo);

  const restrictionsCsv = Array.isArray(params.restrictions)
    ? params.restrictions
        .map((r) => r.trim())
        .filter((r) => r.length > 0)
        .join(",")
    : String(params.restrictions).trim();

  if (restrictionsCsv.length === 0) {
    throw new ValidationError("restrictions filter cannot be empty", {
      restrictions: [
        "Provide at least one restriction field name (e.g. 'rate,stop_sell')",
      ],
    });
  }

  let path = `/api/v1/restrictions?filter[property_id]=${encodeURIComponent(propertyId)}&filter[date][gte]=${params.dateFrom}&filter[date][lte]=${params.dateTo}&filter[restrictions]=${encodeURIComponent(restrictionsCsv)}`;
  if (params.ratePlanId !== undefined) {
    const ratePlanId = assertNonEmptyParam(params.ratePlanId, "ratePlanId");
    path += `&filter[rate_plan_id]=${encodeURIComponent(ratePlanId)}`;
  }

  const response = await client.get<unknown>(path, {
    channexPropertyId: propertyId,
    routeErrors: true,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
  });

  const rawData = isRecord(response.data) ? response.data.data : undefined;
  const data = isRecord(rawData)
    ? (rawData as Record<string, Record<string, Record<string, unknown>>>)
    : {};

  return {
    propertyId,
    data,
    isEmpty: Object.keys(data).length === 0,
    raw: response.data,
  };
}

// ---------------------------------------------------------------------------
// 3. GET /api/v1/tasks/:taskId (Single Check, ZERO Polling Loop)
// ---------------------------------------------------------------------------

export interface PollChannexTaskOptions {
  readonly channexPropertyId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ChannexTaskStatusResult {
  readonly taskId: string;
  readonly status: string | null;
  readonly succeeded: boolean;
  readonly failed: boolean;
  readonly pending: boolean;
  readonly finishedAt: string | null;
  readonly errors: unknown;
  readonly raw: unknown;
}

/**
 * Single non-blocking status check against `GET /api/v1/tasks/:taskId`.
 * Contains ZERO timer/sleep/loop logic; callers schedule delayed checks via BullMQ.
 */
export async function pollChannexTask(
  client: ChannexHttpClient,
  taskId: string,
  options?: PollChannexTaskOptions,
): Promise<ChannexTaskStatusResult> {
  const validTaskId = assertNonEmptyParam(taskId, "taskId");

  const response = await client.get<unknown>(
    `/api/v1/tasks/${encodeURIComponent(validTaskId)}`,
    {
      routeErrors: true,
      ...(options?.channexPropertyId !== undefined
        ? { channexPropertyId: options.channexPropertyId }
        : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    },
  );

  const root = isRecord(response.data) ? response.data : {};
  const dataNode = isRecord(root.data) ? root.data : {};
  const attrs = isRecord(dataNode.attributes) ? dataNode.attributes : dataNode;

  const rawStatus =
    typeof attrs.status === "string" && attrs.status.trim().length > 0
      ? attrs.status.trim().toLowerCase()
      : null;

  const finishedAt =
    typeof attrs.finished_at === "string" && attrs.finished_at.trim().length > 0
      ? attrs.finished_at.trim()
      : null;

  const errors = attrs.errors ?? dataNode.errors ?? null;

  const succeeded =
    rawStatus === "succeeded" ||
    rawStatus === "success" ||
    rawStatus === "completed";
  const failed = rawStatus === "failed" || rawStatus === "error";
  const pending = !succeeded && !failed;

  return {
    taskId: validTaskId,
    status: rawStatus,
    succeeded,
    failed,
    pending,
    finishedAt,
    errors,
    raw: response.data,
  };
}

// ---------------------------------------------------------------------------
// 4. ARI Readback Verification (Empty {} Guard + stop_sell / avail===0 Quirk)
// ---------------------------------------------------------------------------

export type AriReadbackStatus =
  | "SYNCED"
  | "DRIFT_OR_MISSING_PROPERTY"
  | "MISMATCH";

export interface ExpectedAvailabilityReadback {
  readonly roomTypeId: string;
  readonly date: string;
  readonly availability: number;
}

export interface ExpectedRestrictionReadback {
  readonly ratePlanId: string;
  readonly date: string;
  readonly rate?: string;
  readonly stop_sell?: boolean;
  readonly closed_to_arrival?: boolean;
  readonly closed_to_departure?: boolean;
  readonly min_stay_arrival?: number;
  readonly min_stay_through?: number;
  readonly max_stay?: number;
  readonly max_sell?: number | null;
  readonly availability_offset?: number;
  readonly roomTypeId?: string;
  readonly associatedAvailability?: number;
}

export interface VerifyAriReadbackInput {
  readonly propertyId: string;
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly availability?: readonly ExpectedAvailabilityReadback[];
  readonly restrictions?: readonly ExpectedRestrictionReadback[];
  readonly restrictionFields?: readonly string[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface AriReadbackMismatch {
  readonly kind: "availability" | "restriction";
  readonly entityId: string;
  readonly date: string;
  readonly field: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

export interface VerifyAriReadbackResult {
  readonly status: AriReadbackStatus;
  readonly propertyId: string;
  readonly mismatches: readonly AriReadbackMismatch[];
  readonly availabilityEmpty: boolean;
  readonly restrictionsEmpty: boolean;
}

const COMPARABLE_RESTRICTION_FIELDS = [
  "rate",
  "stop_sell",
  "closed_to_arrival",
  "closed_to_departure",
  "min_stay_arrival",
  "min_stay_through",
  "max_stay",
  "max_sell",
  "availability_offset",
] as const;

type ComparableRestrictionField =
  (typeof COMPARABLE_RESTRICTION_FIELDS)[number];

function normalizeNumeric(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string" && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
    const parsed = Number(val.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeBoolean(val: unknown): boolean | null {
  if (typeof val === "boolean") {
    return val;
  }
  if (val === 1 || val === "1" || val === "true") {
    return true;
  }
  if (val === 0 || val === "0" || val === "false") {
    return false;
  }
  return null;
}

function restrictionValuesMatch(
  field: ComparableRestrictionField,
  expected: unknown,
  actual: unknown,
): boolean {
  if (field === "rate") {
    if (typeof expected !== "string") {
      return false;
    }
    const actualStr =
      typeof actual === "string"
        ? actual.trim()
        : typeof actual === "number" && Number.isFinite(actual)
          ? String(actual)
          : null;
    if (actualStr === null || !/^\d+(?:\.\d+)?$/.test(actualStr)) {
      return false;
    }
    return compareAriUnsignedDecimals(expected.trim(), actualStr) === 0;
  }

  if (
    field === "stop_sell" ||
    field === "closed_to_arrival" ||
    field === "closed_to_departure"
  ) {
    return normalizeBoolean(actual) === expected;
  }

  if (field === "max_sell") {
    if (expected === null) {
      return actual === null || actual === undefined;
    }
    return normalizeNumeric(actual) === expected;
  }

  return normalizeNumeric(actual) === expected;
}

function resolveZeroAvailabilityForDate(
  item: ExpectedRestrictionReadback,
  availData: Record<string, Record<string, number>> | undefined,
): boolean {
  if (item.associatedAvailability === 0) {
    return true;
  }
  if (availData === undefined) {
    return false;
  }
  if (item.roomTypeId !== undefined) {
    const val = availData[item.roomTypeId]?.[item.date];
    return normalizeNumeric(val) === 0;
  }
  const roomTypeIds = Object.keys(availData);
  if (roomTypeIds.length === 1) {
    const onlyRoomType = roomTypeIds[0];
    if (onlyRoomType !== undefined) {
      return normalizeNumeric(availData[onlyRoomType]?.[item.date]) === 0;
    }
  }
  return false;
}

/**
 * Verifies live Channex ARI state against expected availability and/or restrictions.
 *
 * - Explicitly flags `{ data: {} }` (`Object.keys(res.data).length === 0`) as
 *   `"DRIFT_OR_MISSING_PROPERTY"` (NEVER treats an empty Channex map as `"SYNCED"`).
 * - Accounts for Channex's documented quirk where `stop_sell` may read back as `true`
 *   when `availability === 0`.
 */
export async function verifyAriReadback(
  client: ChannexHttpClient,
  expected: VerifyAriReadbackInput,
): Promise<VerifyAriReadbackResult> {
  const propertyId = assertNonEmptyParam(expected.propertyId, "propertyId");
  assertValidDateWindow(expected.dateFrom, expected.dateTo);

  const checkAvail =
    (expected.availability !== undefined && expected.availability.length > 0) ||
    expected.restrictions === undefined ||
    expected.restrictions.length === 0;
  const checkRestr =
    expected.restrictions !== undefined && expected.restrictions.length > 0;

  let availabilityEmpty = false;
  let restrictionsEmpty = false;
  let availData: Record<string, Record<string, number>> | undefined;
  let restrData:
    | Record<string, Record<string, Record<string, unknown>>>
    | undefined;

  if (checkAvail) {
    const availRes = await readChannexAvailability(client, {
      propertyId,
      dateFrom: expected.dateFrom,
      dateTo: expected.dateTo,
      ...(expected.signal !== undefined ? { signal: expected.signal } : {}),
      ...(expected.timeoutMs !== undefined
        ? { timeoutMs: expected.timeoutMs }
        : {}),
    });
    availabilityEmpty = availRes.isEmpty;
    availData = availRes.data;
  }

  if (checkRestr && expected.restrictions !== undefined) {
    const requestedFields = new Set<string>(expected.restrictionFields ?? []);
    for (const item of expected.restrictions) {
      for (const field of COMPARABLE_RESTRICTION_FIELDS) {
        if (item[field] !== undefined) {
          requestedFields.add(field);
        }
      }
    }
    const fieldsList =
      requestedFields.size > 0 ? [...requestedFields] : ["rate", "stop_sell"];

    const restrRes = await readChannexRestrictions(client, {
      propertyId,
      dateFrom: expected.dateFrom,
      dateTo: expected.dateTo,
      restrictions: fieldsList,
      ...(expected.signal !== undefined ? { signal: expected.signal } : {}),
      ...(expected.timeoutMs !== undefined
        ? { timeoutMs: expected.timeoutMs }
        : {}),
    });
    restrictionsEmpty = restrRes.isEmpty;
    restrData = restrRes.data;
  }

  if (availabilityEmpty || restrictionsEmpty) {
    return {
      status: "DRIFT_OR_MISSING_PROPERTY",
      propertyId,
      mismatches: [],
      availabilityEmpty,
      restrictionsEmpty,
    };
  }

  const mismatches: AriReadbackMismatch[] = [];

  if (expected.availability !== undefined && availData !== undefined) {
    for (const item of expected.availability) {
      const actualRaw = availData[item.roomTypeId]?.[item.date];
      const actualNum = normalizeNumeric(actualRaw);
      if (actualNum !== item.availability) {
        mismatches.push({
          kind: "availability",
          entityId: item.roomTypeId,
          date: item.date,
          field: "availability",
          expected: item.availability,
          actual: actualRaw ?? null,
        });
      }
    }
  }

  if (expected.restrictions !== undefined && restrData !== undefined) {
    for (const item of expected.restrictions) {
      const dayRecord = restrData[item.ratePlanId]?.[item.date];

      for (const field of COMPARABLE_RESTRICTION_FIELDS) {
        const expectedVal = item[field];
        if (expectedVal === undefined) {
          continue;
        }
        const actualVal = isRecord(dayRecord) ? dayRecord[field] : undefined;

        if (
          field === "stop_sell" &&
          expectedVal === false &&
          normalizeBoolean(actualVal) === true &&
          resolveZeroAvailabilityForDate(item, availData)
        ) {
          continue;
        }

        if (!restrictionValuesMatch(field, expectedVal, actualVal)) {
          mismatches.push({
            kind: "restriction",
            entityId: item.ratePlanId,
            date: item.date,
            field,
            expected: expectedVal,
            actual: actualVal ?? null,
          });
        }
      }
    }
  }

  return {
    status: mismatches.length > 0 ? "MISMATCH" : "SYNCED",
    propertyId,
    mismatches,
    availabilityEmpty: false,
    restrictionsEmpty: false,
  };
}
