import { ValidationError } from "@proffkit/core";
import { z } from "zod";
import { parseChannexInput } from "../errors.js";
import type { ChannexHttpClient } from "../http.js";
import type { ChannexAriBucket } from "../rate-limit.js";
import { MAX_ARI_BYTES, MAX_ARI_VALUES_PER_REQUEST } from "./compress.js";
import {
  assertSingleChannexProperty,
  type ChannexAvailabilityUpdate,
  type ChannexAvailabilityUpdateInput,
  ChannexAvailabilityUpdateSchema,
  type ChannexRestrictionUpdate,
  type ChannexRestrictionUpdateInput,
  ChannexRestrictionUpdateSchema,
} from "./schemas.js";

export type ChannexAriPushStatus =
  | "SUCCEEDED"
  | "PARTIAL_WARNING"
  | "REJECTED_WARNING";

export interface ChannexAriWarningItem {
  readonly message: string;
  readonly code?: string;
  readonly raw: unknown;
}

export interface ChannexAriPushResult {
  readonly status: ChannexAriPushStatus;
  readonly propertyId: string;
  readonly bucket: ChannexAriBucket;
  readonly channexTaskId: string | null;
  readonly warnings: readonly ChannexAriWarningItem[];
  readonly hasPriceBoundWarning: boolean;
  readonly acceptedCount: number;
  readonly rawMeta?: unknown;
}

export interface ChannexAriPushOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const UTF8_ENCODER = new TextEncoder();
const PRICE_BOUND_WARNING_PATTERN =
  /min_price|max_price|min\s+price|max\s+price/i;

const AvailabilityBatchSchema = z.array(ChannexAvailabilityUpdateSchema).min(1);
const RestrictionBatchSchema = z.array(ChannexRestrictionUpdateSchema).min(1);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAriChunkBounds(
  values: readonly unknown[],
  bucketLabel: string,
): void {
  if (values.length > MAX_ARI_VALUES_PER_REQUEST) {
    throw new ValidationError(
      `Channex ${bucketLabel} batch exceeds maximum ${MAX_ARI_VALUES_PER_REQUEST} values per request`,
      {
        values: [
          `Received ${values.length} items; chunk payload to at most ${MAX_ARI_VALUES_PER_REQUEST} items per request`,
        ],
      },
    );
  }

  const byteLength = UTF8_ENCODER.encode(JSON.stringify({ values })).byteLength;
  if (byteLength >= MAX_ARI_BYTES) {
    throw new ValidationError(
      `Channex ${bucketLabel} payload exceeds maximum ${MAX_ARI_BYTES} bytes (2 MiB)`,
      {
        values: [
          `Serialized payload is ${byteLength} bytes; must be strictly less than ${MAX_ARI_BYTES} bytes`,
        ],
      },
    );
  }
}

function extractTaskId(responseBody: unknown): string | null {
  if (!isRecord(responseBody)) {
    return null;
  }

  const dataNode = responseBody.data;
  if (Array.isArray(dataNode)) {
    const first = dataNode[0];
    if (isRecord(first)) {
      if (typeof first.id === "string" && first.id.trim().length > 0) {
        return first.id.trim();
      }
      if (
        isRecord(first.attributes) &&
        typeof first.attributes.id === "string" &&
        first.attributes.id.trim().length > 0
      ) {
        return first.attributes.id.trim();
      }
    }
  } else if (isRecord(dataNode)) {
    if (typeof dataNode.id === "string" && dataNode.id.trim().length > 0) {
      return dataNode.id.trim();
    }
    if (
      isRecord(dataNode.attributes) &&
      typeof dataNode.attributes.id === "string" &&
      dataNode.attributes.id.trim().length > 0
    ) {
      return dataNode.attributes.id.trim();
    }
  }

  if (
    isRecord(responseBody.meta) &&
    typeof responseBody.meta.task_id === "string" &&
    responseBody.meta.task_id.trim().length > 0
  ) {
    return responseBody.meta.task_id.trim();
  }

  return null;
}

function extractAcceptedCount(responseBody: unknown): number {
  if (!isRecord(responseBody)) {
    return 0;
  }
  const dataNode = responseBody.data;
  if (Array.isArray(dataNode)) {
    return dataNode.length;
  }
  if (isRecord(dataNode) && Object.keys(dataNode).length > 0) {
    return 1;
  }
  return 0;
}

function normalizeWarningItem(raw: unknown): ChannexAriWarningItem {
  if (typeof raw === "string") {
    return { message: raw, raw };
  }
  if (isRecord(raw)) {
    const messageCandidate =
      typeof raw.warning === "string" && raw.warning.trim().length > 0
        ? raw.warning.trim()
        : typeof raw.message === "string" && raw.message.trim().length > 0
          ? raw.message.trim()
          : typeof raw.title === "string" && raw.title.trim().length > 0
            ? raw.title.trim()
            : typeof raw.detail === "string" && raw.detail.trim().length > 0
              ? raw.detail.trim()
              : JSON.stringify(raw);
    const code =
      typeof raw.code === "string" && raw.code.trim().length > 0
        ? raw.code.trim()
        : undefined;
    return {
      message: messageCandidate,
      ...(code !== undefined ? { code } : {}),
      raw,
    };
  }
  return {
    message: String(raw),
    raw,
  };
}

function extractWarnings(responseBody: unknown): {
  warnings: ChannexAriWarningItem[];
  rawMeta?: unknown;
} {
  if (!isRecord(responseBody)) {
    return { warnings: [] };
  }

  const rawMeta = responseBody.meta;
  let rawWarnings: unknown[] = [];

  if (isRecord(rawMeta) && Array.isArray(rawMeta.warnings)) {
    rawWarnings = rawMeta.warnings;
  } else if (Array.isArray(responseBody.warnings)) {
    rawWarnings = responseBody.warnings;
  }

  return {
    warnings: rawWarnings.map(normalizeWarningItem),
    ...(rawMeta !== undefined ? { rawMeta } : {}),
  };
}

function detectsPriceBoundWarning(
  warnings: readonly ChannexAriWarningItem[],
): boolean {
  for (const warning of warnings) {
    if (PRICE_BOUND_WARNING_PATTERN.test(warning.message)) {
      return true;
    }
    if (
      warning.code !== undefined &&
      PRICE_BOUND_WARNING_PATTERN.test(warning.code)
    ) {
      return true;
    }
    if (typeof warning.raw === "object" && warning.raw !== null) {
      if (PRICE_BOUND_WARNING_PATTERN.test(JSON.stringify(warning.raw))) {
        return true;
      }
    }
  }
  return false;
}

function buildAriPushResult(
  propertyId: string,
  bucket: ChannexAriBucket,
  responseBody: unknown,
): ChannexAriPushResult {
  const channexTaskId = extractTaskId(responseBody);
  const acceptedCount = extractAcceptedCount(responseBody);
  const { warnings, rawMeta } = extractWarnings(responseBody);
  const hasPriceBoundWarning = detectsPriceBoundWarning(warnings);

  let status: ChannexAriPushStatus;
  if (warnings.length > 0 && acceptedCount === 0) {
    status = "REJECTED_WARNING";
  } else if (warnings.length > 0) {
    status = "PARTIAL_WARNING";
  } else {
    status = "SUCCEEDED";
  }

  return {
    status,
    propertyId,
    bucket,
    channexTaskId,
    warnings,
    hasPriceBoundWarning,
    acceptedCount,
    ...(rawMeta !== undefined ? { rawMeta } : {}),
  };
}

/**
 * Validates and pushes a single-property batch of Channex Availability updates
 * via `POST /api/v1/availability`.
 *
 * - Enforces strictly 1 `property_id` per request + `ChannexAvailabilityUpdateSchema`
 *   + chunk bounds (`<= 2,000` items, `< 2 MiB`) BEFORE any fetch (0 fetches on invalid).
 * - Inspects `meta.warnings` and `data.length === 0` on EVERY 200 OK without retrying warnings.
 */
export async function pushChannexAvailability(
  client: ChannexHttpClient,
  values: readonly ChannexAvailabilityUpdateInput[],
  options?: ChannexAriPushOptions,
): Promise<ChannexAriPushResult> {
  const propertyId = assertSingleChannexProperty(values);
  const validated: ChannexAvailabilityUpdate[] = parseChannexInput(
    AvailabilityBatchSchema,
    values,
    "Invalid Channex availability batch",
  );
  assertAriChunkBounds(validated, "availability");

  const response = await client.post<unknown>(
    "/api/v1/availability",
    { values: validated },
    {
      ariBucket: "avail",
      channexPropertyId: propertyId,
      routeErrors: true,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    },
  );

  return buildAriPushResult(propertyId, "avail", response.data);
}

/**
 * Validates and pushes a single-property batch of Channex Restriction updates
 * via `POST /api/v1/restrictions`.
 *
 * - Enforces strictly 1 `property_id` per request + `ChannexRestrictionUpdateSchema`
 *   (zero-null law except `max_sell: null`, no `min_stay` shorthand, `rate > 0`)
 *   + chunk bounds (`<= 2,000` items, `< 2 MiB`) BEFORE any fetch (0 fetches on invalid).
 * - Inspects `meta.warnings`, `data.length === 0`, `min_price`/`max_price` SSE alert flag,
 *   and `channexTaskId` on EVERY 200 OK without retrying warnings.
 */
export async function pushChannexRestrictions(
  client: ChannexHttpClient,
  values: readonly ChannexRestrictionUpdateInput[],
  options?: ChannexAriPushOptions,
): Promise<ChannexAriPushResult> {
  const propertyId = assertSingleChannexProperty(values);
  const validated: ChannexRestrictionUpdate[] = parseChannexInput(
    RestrictionBatchSchema,
    values,
    "Invalid Channex restriction batch",
  );
  assertAriChunkBounds(validated, "restriction");

  const response = await client.post<unknown>(
    "/api/v1/restrictions",
    { values: validated },
    {
      ariBucket: "restr",
      channexPropertyId: propertyId,
      routeErrors: true,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    },
  );

  return buildAriPushResult(propertyId, "restr", response.data);
}
