import { randomUUID } from "node:crypto";
import {
  CHANNEX_ARI_FIFO_LOCK_TTL_MS,
  type ChannexAriBucket,
  type ChannexAriPushResult,
  type ChannexAriPushStatus,
  type ChannexAriWarningItem,
  ChannexAuthHaltedError,
  type ChannexAvailabilityUpdate,
  type ChannexHttpClient,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  type ChannexRestrictionUpdate,
  type ChannexStateStore,
  ChannexTransientError,
  chunkAriValues,
  compressAvailabilityRanges,
  compressRestrictionRanges,
  createChannexHttpClient,
  pushChannexAvailability,
  pushChannexRestrictions,
} from "@proffkit/channex-client";
import { AppError, ValidationError } from "@proffkit/core";
import {
  type ConnectionOptions,
  type Job,
  type JobsOptions,
  Queue,
  UnrecoverableError,
  Worker,
} from "bullmq";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import { z } from "zod";
import { type AppEnvConfig, loadEnv } from "../env.js";
import { createStandaloneLogger } from "../logger.js";
import { RedisChannexStateStore } from "./redis-governor.js";

export const ARI_SYNC_QUEUE_NAME = "channex-ari-sync" as const;
export const ARI_SYNC_MAX_ATTEMPTS = 5 as const;
export const ARI_SYNC_BACKOFF_STRATEGY = "channex-ari-backoff" as const;

export const ARI_PRIORITY_EXPRESS = 1 as const;
export const ARI_PRIORITY_DEBOUNCE = 5 as const;
export const ARI_PRIORITY_NIGHTLY = 10 as const;
export const ARI_DEBOUNCE_DELAY_MS = 3_000 as const;
export const ARI_LOCK_CONTENTION_DELAY_MS = 1_500 as const;

export type AriSyncLane = "express" | "debounce" | "nightly";

export const ARI_SYNC_DEFAULT_JOB_OPTIONS: Readonly<JobsOptions> =
  Object.freeze({
    attempts: ARI_SYNC_MAX_ATTEMPTS,
    backoff: {
      type: ARI_SYNC_BACKOFF_STRATEGY,
    },
  });

const AriSyncValueItemSchema = z
  .object({
    property_id: z.string().trim().min(1, "value.property_id is required"),
  })
  .passthrough();

export const AriSyncJobDataSchema = z
  .object({
    channex_property_id: z
      .string()
      .trim()
      .min(1, "channex_property_id is required"),
    hotel_id: z.string().trim().min(1).optional(),
    bucket: z.enum(["avail", "restr"]),
    values: z
      .array(AriSyncValueItemSchema)
      .min(1, "values must contain at least one ARI update"),
    correlation_id: z.string().trim().min(1).optional(),
  })
  .passthrough();

export const AriDirtyBatchJobDataSchema = z
  .object({
    channex_property_id: z
      .string()
      .trim()
      .min(1, "channex_property_id is required"),
    hotel_id: z.string().trim().min(1, "hotel_id is required"),
    bucket: z.enum(["avail", "restr"]),
    mode: z.enum(["dirty_recompute", "nightly_full_sync"]),
    lane: z.enum(["express", "debounce", "nightly"]).optional(),
    is_zero_availability: z.boolean().optional(),
    operational_date: z.string().trim().min(1).optional(),
    date_from: z.string().trim().min(1).optional(),
    date_to: z.string().trim().min(1).optional(),
    correlation_id: z.string().trim().min(1).optional(),
  })
  .passthrough();

export type AriSyncValueItem = z.output<typeof AriSyncValueItemSchema>;
export type AriSyncJobData = z.output<typeof AriSyncJobDataSchema>;
export type AriDirtyBatchJobData = z.output<typeof AriDirtyBatchJobDataSchema>;
export type AriSyncAnyJobData = AriSyncJobData | AriDirtyBatchJobData;

export function buildAriDebounceJobId(
  bucket: ChannexAriBucket,
  channexPropertyId: string,
): string {
  const trimmed = channexPropertyId.trim();
  if (trimmed.length === 0) {
    throw new ValidationError("channexPropertyId is required", {
      channexPropertyId: ["channexPropertyId must not be empty"],
    });
  }
  return `ari:batch:${bucket}:${trimmed}`;
}

export function buildAriNightlyJobId(
  bucket: ChannexAriBucket,
  channexPropertyId: string,
  operationalDate: string,
): string {
  const trimmedProp = channexPropertyId.trim();
  const trimmedDate = operationalDate.trim();
  if (trimmedProp.length === 0 || trimmedDate.length === 0) {
    throw new ValidationError(
      "channexPropertyId and operationalDate are required for nightly ARI job ID",
      {
        channexPropertyId: ["Must be a non-empty string"],
        operationalDate: ["Must be a non-empty YYYY-MM-DD date string"],
      },
    );
  }
  return `ari:nightly:${bucket}:${trimmedProp}:${trimmedDate}`;
}

/**
 * Computes strictly 5x exponential backoff for transient ARI errors:
 * attempt 1 -> 2s, attempt 2 -> 4s, attempt 3 -> 8s, attempt 4 -> 16s, attempt 5 -> 32s.
 */
export function computeAriExponentialBackoffMs(attemptsMade: number): number {
  const attempt = Math.max(1, Math.trunc(attemptsMade));
  return Math.min(32_000, 2_000 * 2 ** (attempt - 1));
}

/**
 * Computes the exact 0%-CPU BullMQ delayed requeue duration for 429 / governor throttling:
 * strictly `(retryAfterSeconds + 1) * 1000` milliseconds.
 */
export function computeRateLimitDelayMs(retryAfterSeconds: number): number {
  const safeSeconds =
    Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? retryAfterSeconds
      : 0;
  return (safeSeconds + 1) * 1000;
}

/**
 * Validates that an ARI sync job payload targets STRICTLY 1 `channex_property_id`.
 * Multi-property batches or mismatched `property_id` entries immediately throw
 * `UnrecoverableError` before any network call or retry can occur.
 */
export function validateSinglePropertyAriJob(data: unknown): AriSyncJobData {
  const parsed = AriSyncJobDataSchema.safeParse(data);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "_root"}: ${issue.message}`)
      .join("; ");
    throw new UnrecoverableError(
      `Invalid ARI sync job payload: ${issueSummary}`,
    );
  }

  const jobData = parsed.data;
  const distinctPropertyIds = new Set<string>();

  for (const item of jobData.values) {
    distinctPropertyIds.add(item.property_id);
  }

  if (distinctPropertyIds.size !== 1) {
    throw new UnrecoverableError(
      `ARI sync job rejected: strictly 1 channex_property_id allowed per job/call (received ${distinctPropertyIds.size} distinct property_ids)`,
    );
  }

  const [onlyPropertyId] = distinctPropertyIds;
  if (onlyPropertyId !== jobData.channex_property_id) {
    throw new UnrecoverableError(
      `ARI sync job rejected: payload values property_id "${onlyPropertyId}" does not match job channex_property_id "${jobData.channex_property_id}"`,
    );
  }

  return jobData;
}

function validateDirtyBatchAriJob(data: unknown): AriDirtyBatchJobData {
  const parsed = AriDirtyBatchJobDataSchema.safeParse(data);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "_root"}: ${issue.message}`)
      .join("; ");
    throw new UnrecoverableError(
      `Invalid ARI dirty-batch job payload: ${issueSummary}`,
    );
  }
  return parsed.data;
}

function isDirtyBatchJobPayload(data: unknown): boolean {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const record = data as Record<string, unknown>;
  return (
    record.mode === "dirty_recompute" || record.mode === "nightly_full_sync"
  );
}

// ---------------------------------------------------------------------------
// Phase 1 Stepping-Stone Interfaces (NO SQL migrations; swappable in Phase 2)
// ---------------------------------------------------------------------------

export interface AriDirtyScope {
  readonly markerIds: readonly string[];
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly roomTypeIds?: readonly string[];
  readonly ratePlanIds?: readonly string[];
  readonly isFullSync?: boolean;
  readonly metadata?: Record<string, unknown>;
}

/**
 * Redacted HTTP audit record locked for Phase 2's `t17b_channex_http_audit` table.
 * Never includes credentials, `user-api-key`, request headers, or raw guest PII.
 */
export interface ChannexHttpAuditRecord {
  readonly hotel_id: string;
  readonly channex_property_id: string;
  readonly bucket: ChannexAriBucket;
  readonly endpoint: "/api/v1/availability" | "/api/v1/restrictions";
  readonly status: ChannexAriPushStatus;
  readonly channex_task_id: string | null;
  readonly accepted_count: number;
  readonly warning_count: number;
  readonly has_price_bound_warning: boolean;
  readonly chunk_index: number;
  readonly total_chunks: number;
  readonly value_count: number;
  readonly correlation_id: string | null;
  readonly recorded_at: string;
}

export interface AriOwnerSseAlertEvent {
  readonly code: "CHANNEX_PRICE_BOUND_WARNING" | "CHANNEX_ARI_WARNING";
  readonly hotel_id: string;
  readonly channex_property_id: string;
  readonly bucket: ChannexAriBucket;
  readonly channex_task_id: string | null;
  readonly warnings: readonly ChannexAriWarningItem[];
  readonly message: string;
}

export interface AriAuthHaltedAlertEvent {
  readonly channex_property_id: string;
  readonly bucket: ChannexAriBucket;
  readonly error: ChannexAuthHaltedError;
}

export interface AriReprovisionRequiredEvent {
  readonly channex_property_id: string;
  readonly bucket: ChannexAriBucket;
  readonly error: ChannexReprovisionRequiredError;
}

export interface AriDeadLetterEvent {
  readonly channex_property_id: string;
  readonly bucket: ChannexAriBucket;
  readonly statusCode: number;
  readonly details: unknown;
  readonly error: ChannexNonRetryableError | AppError;
  readonly code?: string;
  readonly hotel_id?: string;
  readonly channex_task_id?: string | null;
  readonly warnings?: readonly ChannexAriWarningItem[];
}

export interface AriSyncDataSource {
  consumePendingDirtyMarkers(
    hotelId: string,
    channexPropertyId: string,
    bucket: ChannexAriBucket,
  ): Promise<AriDirtyScope | null>;
  computeLiveAvailability(
    hotelId: string,
    channexPropertyId: string,
    dirtyScope: AriDirtyScope,
  ): Promise<readonly ChannexAvailabilityUpdate[]>;
  computeLiveRestrictions(
    hotelId: string,
    channexPropertyId: string,
    dirtyScope: AriDirtyScope,
  ): Promise<readonly ChannexRestrictionUpdate[]>;
  requeueDirtyMarkers?(
    hotelId: string,
    channexPropertyId: string,
    bucket: ChannexAriBucket,
    dirtyScope: AriDirtyScope,
  ): Promise<void> | void;
  recordHttpAudit?(record: ChannexHttpAuditRecord): Promise<void> | void;
  recordDeadLetter?(event: AriDeadLetterEvent): Promise<void> | void;
  emitOwnerSseAlert?(alert: AriOwnerSseAlertEvent): Promise<void> | void;
}

export interface AriSyncRemovableJobLike {
  readonly id?: string | undefined;
  getState?(): Promise<string>;
  remove(): Promise<void>;
}

export interface AriSyncDelayQueueLike {
  add(
    name: string,
    data: AriSyncAnyJobData,
    opts?: JobsOptions,
  ): Promise<unknown>;
  getJob?(jobId: string): Promise<AriSyncRemovableJobLike | null | undefined>;
  remove?(jobId: string): Promise<number>;
}

export interface EnqueueAriDirtyBatchInput {
  readonly hotelId: string;
  readonly channexPropertyId: string;
  readonly bucket: ChannexAriBucket;
  readonly availability?: number;
  readonly isZeroAvailability?: boolean;
  readonly lane?: AriSyncLane;
  readonly operationalDate?: string;
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly correlationId?: string;
}

export interface EnqueueAriDirtyBatchResult {
  readonly lane: AriSyncLane;
  readonly jobId: string;
  readonly jobName: string;
  readonly delayMs: number;
  readonly priority: number;
  readonly preemptedDebounceJob: boolean;
}

async function cancelPendingDebounceJob(
  queue: AriSyncDelayQueueLike,
  debounceJobId: string,
): Promise<boolean> {
  if (queue.getJob !== undefined) {
    const existing = await queue.getJob(debounceJobId);
    if (existing !== null && existing !== undefined) {
      const state =
        existing.getState !== undefined ? await existing.getState() : "delayed";
      if (
        state === "delayed" ||
        state === "waiting" ||
        state === "prioritized" ||
        state === "waiting-children"
      ) {
        try {
          await existing.remove();
          return true;
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  if (queue.remove !== undefined) {
    try {
      const removed = await queue.remove(debounceJobId);
      return removed > 0;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * 2-Speed + Nightly BullMQ enqueue helper on `"channex-ari-sync"`:
 * - **Express Lane** (`availability === 0` or `isZeroAvailability === true` or `lane === "express"`):
 *   `delay: 0`, `priority: 1`; cancels/preempts any waiting/delayed 3,000ms debounce job for `(bucket, channexPropertyId)`.
 * - **Debounce Lane** (normal delta):
 *   `delay: 3_000`, `priority: 5`; deterministic `jobId: "ari:batch:{bucket}:{channexPropertyId}"` with sliding coalescing.
 * - **Nightly Full Sync Lane** (`lane === "nightly"`):
 *   `delay: 0`, `priority: 10`; deterministic `jobId: "ari:nightly:{bucket}:{channexPropertyId}:{operationalDate}"`.
 */
export async function enqueueAriDirtyBatch(
  queue: AriSyncDelayQueueLike,
  input: EnqueueAriDirtyBatchInput,
): Promise<EnqueueAriDirtyBatchResult> {
  const hotelId = input.hotelId.trim();
  const channexPropertyId = input.channexPropertyId.trim();

  if (hotelId.length === 0 || channexPropertyId.length === 0) {
    throw new ValidationError(
      "hotelId and channexPropertyId are required to enqueue ARI dirty batch",
      {
        ...(hotelId.length === 0 ? { hotelId: ["Must not be empty"] } : {}),
        ...(channexPropertyId.length === 0
          ? { channexPropertyId: ["Must not be empty"] }
          : {}),
      },
    );
  }

  const resolvedLane: AriSyncLane =
    input.lane === "nightly"
      ? "nightly"
      : input.lane === "express" ||
          input.isZeroAvailability === true ||
          input.availability === 0
        ? "express"
        : "debounce";

  if (resolvedLane === "nightly") {
    const operationalDate = (
      input.operationalDate ??
      input.dateFrom ??
      ""
    ).trim();
    if (operationalDate.length === 0) {
      throw new ValidationError(
        "operationalDate is required when enqueueing nightly full ARI sync",
        {
          operationalDate: ["Provide YYYY-MM-DD operationalDate"],
        },
      );
    }

    const jobId = buildAriNightlyJobId(
      input.bucket,
      channexPropertyId,
      operationalDate,
    );
    const jobName = `ari-nightly-${input.bucket}`;
    const payload: AriDirtyBatchJobData = {
      hotel_id: hotelId,
      channex_property_id: channexPropertyId,
      bucket: input.bucket,
      mode: "nightly_full_sync",
      lane: "nightly",
      operational_date: operationalDate,
      ...(input.dateFrom !== undefined ? { date_from: input.dateFrom } : {}),
      ...(input.dateTo !== undefined ? { date_to: input.dateTo } : {}),
      ...(input.correlationId !== undefined
        ? { correlation_id: input.correlationId }
        : {}),
    };

    await queue.add(jobName, payload, {
      ...ARI_SYNC_DEFAULT_JOB_OPTIONS,
      jobId,
      delay: 0,
      priority: ARI_PRIORITY_NIGHTLY,
    });

    return {
      lane: "nightly",
      jobId,
      jobName,
      delayMs: 0,
      priority: ARI_PRIORITY_NIGHTLY,
      preemptedDebounceJob: false,
    };
  }

  const debounceJobId = buildAriDebounceJobId(input.bucket, channexPropertyId);

  if (resolvedLane === "express") {
    const preemptedDebounceJob = await cancelPendingDebounceJob(
      queue,
      debounceJobId,
    );
    const expressJobId = `ari:express:${input.bucket}:${channexPropertyId}:${randomUUID()}`;
    const jobName = `ari-express-${input.bucket}`;
    const payload: AriDirtyBatchJobData = {
      hotel_id: hotelId,
      channex_property_id: channexPropertyId,
      bucket: input.bucket,
      mode: "dirty_recompute",
      lane: "express",
      is_zero_availability: true,
      ...(input.dateFrom !== undefined ? { date_from: input.dateFrom } : {}),
      ...(input.dateTo !== undefined ? { date_to: input.dateTo } : {}),
      ...(input.correlationId !== undefined
        ? { correlation_id: input.correlationId }
        : {}),
    };

    await queue.add(jobName, payload, {
      ...ARI_SYNC_DEFAULT_JOB_OPTIONS,
      jobId: expressJobId,
      delay: 0,
      priority: ARI_PRIORITY_EXPRESS,
    });

    return {
      lane: "express",
      jobId: expressJobId,
      jobName,
      delayMs: 0,
      priority: ARI_PRIORITY_EXPRESS,
      preemptedDebounceJob,
    };
  }

  // Sliding debounce coalescing: cancel waiting/delayed debounce job before re-scheduling 3,000ms timer
  await cancelPendingDebounceJob(queue, debounceJobId);
  const jobName = `ari-debounce-${input.bucket}`;
  const payload: AriDirtyBatchJobData = {
    hotel_id: hotelId,
    channex_property_id: channexPropertyId,
    bucket: input.bucket,
    mode: "dirty_recompute",
    lane: "debounce",
    is_zero_availability: false,
    ...(input.dateFrom !== undefined ? { date_from: input.dateFrom } : {}),
    ...(input.dateTo !== undefined ? { date_to: input.dateTo } : {}),
    ...(input.correlationId !== undefined
      ? { correlation_id: input.correlationId }
      : {}),
  };

  await queue.add(jobName, payload, {
    ...ARI_SYNC_DEFAULT_JOB_OPTIONS,
    jobId: debounceJobId,
    delay: ARI_DEBOUNCE_DELAY_MS,
    priority: ARI_PRIORITY_DEBOUNCE,
  });

  return {
    lane: "debounce",
    jobId: debounceJobId,
    jobName,
    delayMs: ARI_DEBOUNCE_DELAY_MS,
    priority: ARI_PRIORITY_DEBOUNCE,
    preemptedDebounceJob: false,
  };
}

export type AriSyncJobResult =
  | {
      readonly status: "synced";
      readonly channex_property_id: string;
      readonly bucket: ChannexAriBucket;
      readonly count: number;
      readonly response: unknown;
      readonly chunksSent?: number;
      readonly taskIds?: readonly (string | null)[];
    }
  | {
      readonly status: "warning_dead_lettered";
      readonly channex_property_id: string;
      readonly bucket: ChannexAriBucket;
      readonly count: number;
      readonly chunksSent: number;
      readonly taskIds: readonly (string | null)[];
      readonly warnings: readonly ChannexAriWarningItem[];
      readonly hasPriceBoundWarning: boolean;
    }
  | {
      readonly status: "noop_clean";
      readonly channex_property_id: string;
      readonly bucket: ChannexAriBucket;
      readonly count: 0;
    }
  | {
      readonly status: "requeued_delayed";
      readonly channex_property_id: string;
      readonly bucket: ChannexAriBucket;
      readonly delayMs: number;
      readonly retryAfterSeconds: number;
      readonly reason?: "rate_limit" | "lock_held";
    };

export interface AriSyncProcessorDeps {
  readonly pushAri?: (jobData: AriSyncJobData) => Promise<unknown>;
  readonly channexClient?: ChannexHttpClient;
  readonly dataSource?: AriSyncDataSource;
  readonly stateStore?: Pick<
    ChannexStateStore,
    "acquireAriLock" | "releaseAriLock"
  >;
  readonly lockTtlMs?: number;
  readonly lockContentionDelayMs?: number;
  readonly queue?: AriSyncDelayQueueLike;
  readonly scheduleDelayed?: (
    data: AriSyncAnyJobData,
    delayMs: number,
    error: ChannexRateLimitError,
    jobName: string,
  ) => Promise<unknown>;
  readonly onPoAlert?: (event: AriAuthHaltedAlertEvent) => Promise<void> | void;
  readonly onReprovisionRequired?: (
    event: AriReprovisionRequiredEvent,
  ) => Promise<void> | void;
  readonly onDeadLetter?: (event: AriDeadLetterEvent) => Promise<void> | void;
  readonly onHttpAudit?: (
    record: ChannexHttpAuditRecord,
  ) => Promise<void> | void;
  readonly onOwnerSseAlert?: (
    alert: AriOwnerSseAlertEvent,
  ) => Promise<void> | void;
  readonly logger?: Logger;
}

async function requeueWithZeroCpuDelay(
  deps: AriSyncProcessorDeps,
  job: Job<AriSyncAnyJobData, AriSyncJobResult>,
  data: AriSyncAnyJobData,
  delayMs: number,
  rateLimitError: ChannexRateLimitError,
  jobName: string,
  priority?: number,
): Promise<void> {
  if (deps.scheduleDelayed !== undefined) {
    await deps.scheduleDelayed(data, delayMs, rateLimitError, jobName);
    return;
  }

  if (deps.queue !== undefined) {
    await deps.queue.add(jobName, data, {
      ...ARI_SYNC_DEFAULT_JOB_OPTIONS,
      delay: delayMs,
      ...(priority !== undefined ? { priority } : {}),
    });
    return;
  }

  if (typeof job.moveToDelayed === "function") {
    await job.moveToDelayed(Date.now() + delayMs, job.token);
    return;
  }

  throw new Error(
    "ChannexRateLimitError encountered without scheduleDelayed handler, BullMQ queue, or job.moveToDelayed",
  );
}

/**
 * Builds the BullMQ job processor for Channex ARI availability/restrictions sync.
 *
 * Supports both:
 * 1. Legacy I/03 direct-values jobs (`validateSinglePropertyAriJob` + `deps.pushAri`)
 * 2. Phase 1 live-recompute dirty-batch & nightly full-sync jobs:
 *    - 30s per-(bucket, property) FIFO lock via `stateStore.acquireAriLock` / `releaseAriLock`
 *    - Live truth recomputation at send time via `AriSyncDataSource`
 *    - Run-length / Last-Win compression + dual 2,000-item / 2 MiB chunking
 *    - `pushChannexAvailability` / `pushChannexRestrictions` with `meta.warnings` handling
 *      (0 retries on warnings, `CHANNEX_ARI_WARNING` dead-letter, Owner SSE alert on `min_price`/`max_price`)
 *    - Redacted `t17b_channex_http_audit` persistence carrying `channex_task_id`
 *
 * Error routing:
 * - Single-property violation -> `UnrecoverableError` (0 fetches, 0 retries)
 * - `ChannexRateLimitError` (429 / governor) -> 0%-CPU delayed requeue at `(retryAfterSeconds + 1) * 1000` ms
 * - `ChannexTransientError` (5xx / network / timeout) -> rethrown for 5x exponential backoff (2s..32s)
 * - `ChannexAuthHaltedError` (401) -> `onPoAlert` + `UnrecoverableError` (0 retries)
 * - `ChannexReprovisionRequiredError` (404) -> `onReprovisionRequired` + `UnrecoverableError` (0 retries)
 * - `ChannexNonRetryableError` (400/403/422) -> `onDeadLetter` + `UnrecoverableError` (0 retries)
 */
export function createAriSyncProcessor(
  deps: AriSyncProcessorDeps,
): (
  job: Job<AriSyncAnyJobData, AriSyncJobResult>,
) => Promise<AriSyncJobResult> {
  return async (
    job: Job<AriSyncAnyJobData, AriSyncJobResult>,
  ): Promise<AriSyncJobResult> => {
    const isDirtyMode =
      deps.dataSource !== undefined && isDirtyBatchJobPayload(job.data);

    if (!isDirtyMode) {
      const validated = validateSinglePropertyAriJob(job.data);
      const lockToken = randomUUID();
      const hasLockApi =
        deps.stateStore?.acquireAriLock !== undefined &&
        deps.stateStore?.releaseAriLock !== undefined;

      if (hasLockApi && deps.stateStore?.acquireAriLock !== undefined) {
        const acquired = await deps.stateStore.acquireAriLock(
          validated.bucket,
          validated.channex_property_id,
          lockToken,
          deps.lockTtlMs ?? CHANNEX_ARI_FIFO_LOCK_TTL_MS,
        );
        if (!acquired) {
          const delayMs =
            deps.lockContentionDelayMs ?? ARI_LOCK_CONTENTION_DELAY_MS;
          const retryAfterSeconds = Math.max(1, Math.ceil(delayMs / 1000));
          const jobName = job.name || `ari-${validated.bucket}`;
          const lockErr = new ChannexRateLimitError({
            bucket: validated.bucket,
            propertyId: validated.channex_property_id,
            retryAfterSeconds,
            message: `ARI FIFO lock held for (${validated.bucket}, ${validated.channex_property_id}); delaying ${delayMs}ms`,
          });
          await requeueWithZeroCpuDelay(
            deps,
            job,
            validated,
            delayMs,
            lockErr,
            jobName,
          );
          return {
            status: "requeued_delayed",
            channex_property_id: validated.channex_property_id,
            bucket: validated.bucket,
            delayMs,
            retryAfterSeconds,
            reason: "lock_held",
          };
        }
      }

      try {
        if (deps.pushAri === undefined) {
          throw new UnrecoverableError(
            "ARI sync processor missing pushAri handler for direct-values job",
          );
        }
        const response = await deps.pushAri(validated);
        return {
          status: "synced",
          channex_property_id: validated.channex_property_id,
          bucket: validated.bucket,
          count: validated.values.length,
          response,
        };
      } catch (error: unknown) {
        return handleAriSyncError(deps, job, validated, error);
      } finally {
        if (hasLockApi && deps.stateStore?.releaseAriLock !== undefined) {
          await deps.stateStore.releaseAriLock(
            validated.bucket,
            validated.channex_property_id,
            lockToken,
          );
        }
      }
    }

    // Phase 1 Live-Recompute Dirty-Batch / Nightly Full-Sync Pipeline
    const dirtyJob = validateDirtyBatchAriJob(job.data);
    const dataSource = deps.dataSource;
    if (dataSource === undefined) {
      throw new UnrecoverableError(
        "ARI sync processor missing dataSource for dirty-recompute job",
      );
    }

    const lockToken = randomUUID();
    const hasLockApi =
      deps.stateStore?.acquireAriLock !== undefined &&
      deps.stateStore?.releaseAriLock !== undefined;

    if (hasLockApi && deps.stateStore?.acquireAriLock !== undefined) {
      const acquired = await deps.stateStore.acquireAriLock(
        dirtyJob.bucket,
        dirtyJob.channex_property_id,
        lockToken,
        deps.lockTtlMs ?? CHANNEX_ARI_FIFO_LOCK_TTL_MS,
      );
      if (!acquired) {
        const delayMs =
          deps.lockContentionDelayMs ?? ARI_LOCK_CONTENTION_DELAY_MS;
        const retryAfterSeconds = Math.max(1, Math.ceil(delayMs / 1000));
        const jobName = job.name || `ari-${dirtyJob.bucket}`;
        const lockErr = new ChannexRateLimitError({
          bucket: dirtyJob.bucket,
          propertyId: dirtyJob.channex_property_id,
          retryAfterSeconds,
          message: `ARI FIFO lock held for (${dirtyJob.bucket}, ${dirtyJob.channex_property_id}); delaying ${delayMs}ms`,
        });
        await requeueWithZeroCpuDelay(
          deps,
          job,
          dirtyJob,
          delayMs,
          lockErr,
          jobName,
          dirtyJob.lane === "express"
            ? ARI_PRIORITY_EXPRESS
            : dirtyJob.lane === "nightly"
              ? ARI_PRIORITY_NIGHTLY
              : ARI_PRIORITY_DEBOUNCE,
        );
        return {
          status: "requeued_delayed",
          channex_property_id: dirtyJob.channex_property_id,
          bucket: dirtyJob.bucket,
          delayMs,
          retryAfterSeconds,
          reason: "lock_held",
        };
      }
    }

    let consumedScope: AriDirtyScope | null = null;
    try {
      const pendingScope = await dataSource.consumePendingDirtyMarkers(
        dirtyJob.hotel_id,
        dirtyJob.channex_property_id,
        dirtyJob.bucket,
      );

      if (pendingScope === null) {
        if (dirtyJob.mode === "nightly_full_sync") {
          consumedScope = {
            markerIds: [],
            isFullSync: true,
            ...(dirtyJob.date_from !== undefined
              ? { dateFrom: dirtyJob.date_from }
              : {}),
            ...(dirtyJob.date_to !== undefined
              ? { dateTo: dirtyJob.date_to }
              : {}),
          };
        } else {
          return {
            status: "noop_clean",
            channex_property_id: dirtyJob.channex_property_id,
            bucket: dirtyJob.bucket,
            count: 0,
          };
        }
      } else {
        consumedScope =
          dirtyJob.mode === "nightly_full_sync"
            ? {
                ...pendingScope,
                isFullSync: true,
                ...(dirtyJob.date_from !== undefined
                  ? { dateFrom: dirtyJob.date_from }
                  : {}),
                ...(dirtyJob.date_to !== undefined
                  ? { dateTo: dirtyJob.date_to }
                  : {}),
              }
            : pendingScope;
      }

      const channexClient = deps.channexClient;
      if (channexClient === undefined) {
        throw new UnrecoverableError(
          "ARI sync processor missing channexClient for live dirty-batch push",
        );
      }

      const pushResults: ChannexAriPushResult[] = [];
      let totalCompressedValues = 0;

      if (dirtyJob.bucket === "avail") {
        const liveValues = await dataSource.computeLiveAvailability(
          dirtyJob.hotel_id,
          dirtyJob.channex_property_id,
          consumedScope,
        );
        if (liveValues.length === 0) {
          return {
            status: "noop_clean",
            channex_property_id: dirtyJob.channex_property_id,
            bucket: dirtyJob.bucket,
            count: 0,
          };
        }
        const compressed = compressAvailabilityRanges(liveValues);
        totalCompressedValues = compressed.length;
        const chunks = chunkAriValues(compressed);

        for (let i = 0; i < chunks.length; i += 1) {
          const chunk = chunks[i];
          if (chunk === undefined || chunk.length === 0) {
            continue;
          }
          const pushResult = await pushChannexAvailability(
            channexClient,
            chunk,
          );
          pushResults.push(pushResult);
          await recordPushOutcome({
            deps,
            dataSource,
            dirtyJob,
            endpoint: "/api/v1/availability",
            pushResult,
            chunkIndex: i,
            totalChunks: chunks.length,
            valueCount: chunk.length,
          });
        }
      } else {
        const liveValues = await dataSource.computeLiveRestrictions(
          dirtyJob.hotel_id,
          dirtyJob.channex_property_id,
          consumedScope,
        );
        if (liveValues.length === 0) {
          return {
            status: "noop_clean",
            channex_property_id: dirtyJob.channex_property_id,
            bucket: dirtyJob.bucket,
            count: 0,
          };
        }
        const compressed = compressRestrictionRanges(liveValues);
        totalCompressedValues = compressed.length;
        const chunks = chunkAriValues(compressed);

        for (let i = 0; i < chunks.length; i += 1) {
          const chunk = chunks[i];
          if (chunk === undefined || chunk.length === 0) {
            continue;
          }
          const pushResult = await pushChannexRestrictions(
            channexClient,
            chunk,
          );
          pushResults.push(pushResult);
          await recordPushOutcome({
            deps,
            dataSource,
            dirtyJob,
            endpoint: "/api/v1/restrictions",
            pushResult,
            chunkIndex: i,
            totalChunks: chunks.length,
            valueCount: chunk.length,
          });
        }
      }

      const taskIds = pushResults.map((r) => r.channexTaskId);
      const allWarnings = pushResults.flatMap((r) => r.warnings);
      const hasPriceBoundWarning = pushResults.some(
        (r) => r.hasPriceBoundWarning,
      );
      const hadWarning = pushResults.some(
        (r) =>
          r.status === "REJECTED_WARNING" || r.status === "PARTIAL_WARNING",
      );

      if (hadWarning) {
        return {
          status: "warning_dead_lettered",
          channex_property_id: dirtyJob.channex_property_id,
          bucket: dirtyJob.bucket,
          count: totalCompressedValues,
          chunksSent: pushResults.length,
          taskIds,
          warnings: allWarnings,
          hasPriceBoundWarning,
        };
      }

      return {
        status: "synced",
        channex_property_id: dirtyJob.channex_property_id,
        bucket: dirtyJob.bucket,
        count: totalCompressedValues,
        chunksSent: pushResults.length,
        taskIds,
        response: pushResults.length === 1 ? pushResults[0] : pushResults,
      };
    } catch (error: unknown) {
      if (
        consumedScope !== null &&
        (error instanceof ChannexRateLimitError ||
          error instanceof ChannexTransientError)
      ) {
        await dataSource.requeueDirtyMarkers?.(
          dirtyJob.hotel_id,
          dirtyJob.channex_property_id,
          dirtyJob.bucket,
          consumedScope,
        );
      }
      return handleAriSyncError(deps, job, dirtyJob, error);
    } finally {
      if (hasLockApi && deps.stateStore?.releaseAriLock !== undefined) {
        await deps.stateStore.releaseAriLock(
          dirtyJob.bucket,
          dirtyJob.channex_property_id,
          lockToken,
        );
      }
    }
  };
}

async function recordPushOutcome(params: {
  readonly deps: AriSyncProcessorDeps;
  readonly dataSource: AriSyncDataSource;
  readonly dirtyJob: AriDirtyBatchJobData;
  readonly endpoint: "/api/v1/availability" | "/api/v1/restrictions";
  readonly pushResult: ChannexAriPushResult;
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly valueCount: number;
}): Promise<void> {
  const {
    deps,
    dataSource,
    dirtyJob,
    endpoint,
    pushResult,
    chunkIndex,
    totalChunks,
    valueCount,
  } = params;

  const auditRecord: ChannexHttpAuditRecord = {
    hotel_id: dirtyJob.hotel_id,
    channex_property_id: dirtyJob.channex_property_id,
    bucket: dirtyJob.bucket,
    endpoint,
    status: pushResult.status,
    channex_task_id: pushResult.channexTaskId,
    accepted_count: pushResult.acceptedCount,
    warning_count: pushResult.warnings.length,
    has_price_bound_warning: pushResult.hasPriceBoundWarning,
    chunk_index: chunkIndex,
    total_chunks: totalChunks,
    value_count: valueCount,
    correlation_id: dirtyJob.correlation_id ?? null,
    recorded_at: new Date().toISOString(),
  };

  await dataSource.recordHttpAudit?.(auditRecord);
  await deps.onHttpAudit?.(auditRecord);

  if (
    pushResult.status === "REJECTED_WARNING" ||
    pushResult.status === "PARTIAL_WARNING"
  ) {
    const warningSummary =
      pushResult.warnings.map((w) => w.message).join("; ") ||
      `Channex ARI push returned ${pushResult.status}`;

    const warningErr = new AppError(
      422,
      "CHANNEX_ARI_WARNING",
      warningSummary,
      {
        status: pushResult.status,
        channex_task_id: pushResult.channexTaskId,
        warnings: pushResult.warnings,
        hasPriceBoundWarning: pushResult.hasPriceBoundWarning,
      },
    );

    const deadLetterEvent: AriDeadLetterEvent = {
      code: "CHANNEX_ARI_WARNING",
      hotel_id: dirtyJob.hotel_id,
      channex_property_id: dirtyJob.channex_property_id,
      bucket: dirtyJob.bucket,
      statusCode: 200,
      channex_task_id: pushResult.channexTaskId,
      warnings: pushResult.warnings,
      details: {
        status: pushResult.status,
        channex_task_id: pushResult.channexTaskId,
        warnings: pushResult.warnings,
        hasPriceBoundWarning: pushResult.hasPriceBoundWarning,
      },
      error: warningErr,
    };

    await dataSource.recordDeadLetter?.(deadLetterEvent);
    await deps.onDeadLetter?.(deadLetterEvent);

    if (pushResult.hasPriceBoundWarning) {
      const alert: AriOwnerSseAlertEvent = {
        code: "CHANNEX_PRICE_BOUND_WARNING",
        hotel_id: dirtyJob.hotel_id,
        channex_property_id: dirtyJob.channex_property_id,
        bucket: dirtyJob.bucket,
        channex_task_id: pushResult.channexTaskId,
        warnings: pushResult.warnings,
        message: warningSummary,
      };
      await dataSource.emitOwnerSseAlert?.(alert);
      await deps.onOwnerSseAlert?.(alert);
    }

    deps.logger?.warn(
      {
        hotel_id: dirtyJob.hotel_id,
        channex_property_id: dirtyJob.channex_property_id,
        bucket: dirtyJob.bucket,
        status: pushResult.status,
        channex_task_id: pushResult.channexTaskId,
        warningCount: pushResult.warnings.length,
        hasPriceBoundWarning: pushResult.hasPriceBoundWarning,
      },
      "Channex ARI push returned warning; dead-lettered without retry",
    );
  }
}

async function handleAriSyncError(
  deps: AriSyncProcessorDeps,
  job: Job<AriSyncAnyJobData, AriSyncJobResult>,
  validated: AriSyncAnyJobData,
  error: unknown,
): Promise<AriSyncJobResult> {
  if (error instanceof UnrecoverableError) {
    throw error;
  }

  if (error instanceof ChannexRateLimitError) {
    const delayMs = computeRateLimitDelayMs(error.retryAfterSeconds);
    const jobName = job.name || `ari-${validated.bucket}`;

    await requeueWithZeroCpuDelay(
      deps,
      job,
      validated,
      delayMs,
      error,
      jobName,
    );

    deps.logger?.warn(
      {
        channex_property_id: validated.channex_property_id,
        bucket: validated.bucket,
        delayMs,
        retryAfterSeconds: error.retryAfterSeconds,
      },
      "ARI sync rate-limited; requeued as 0%-CPU delayed BullMQ job",
    );

    return {
      status: "requeued_delayed",
      channex_property_id: validated.channex_property_id,
      bucket: validated.bucket,
      delayMs,
      retryAfterSeconds: error.retryAfterSeconds,
    };
  }

  if (error instanceof ChannexTransientError) {
    throw error;
  }

  if (error instanceof ChannexAuthHaltedError) {
    await deps.onPoAlert?.({
      channex_property_id: validated.channex_property_id,
      bucket: validated.bucket,
      error,
    });
    throw new UnrecoverableError(`[${error.code}] ${error.title}`);
  }

  if (error instanceof ChannexReprovisionRequiredError) {
    await deps.onReprovisionRequired?.({
      channex_property_id: validated.channex_property_id,
      bucket: validated.bucket,
      error,
    });
    throw new UnrecoverableError(`[${error.code}] ${error.title}`);
  }

  if (error instanceof ChannexNonRetryableError) {
    const deadLetterEvent: AriDeadLetterEvent = {
      channex_property_id: validated.channex_property_id,
      bucket: validated.bucket,
      statusCode: error.statusCode,
      details: error.details,
      error,
    };
    await deps.dataSource?.recordDeadLetter?.(deadLetterEvent);
    await deps.onDeadLetter?.(deadLetterEvent);
    throw new UnrecoverableError(
      `[${error.code}:${error.statusCode}] ${error.title}`,
    );
  }

  if (
    error instanceof AppError &&
    error.statusCode >= 400 &&
    error.statusCode < 500 &&
    error.statusCode !== 429
  ) {
    const deadLetterEvent: AriDeadLetterEvent = {
      channex_property_id: validated.channex_property_id,
      bucket: validated.bucket,
      statusCode: error.statusCode,
      details: error.details,
      error,
    };
    await deps.dataSource?.recordDeadLetter?.(deadLetterEvent);
    await deps.onDeadLetter?.(deadLetterEvent);
    throw new UnrecoverableError(`[${error.code}] ${error.title}`);
  }

  if (error instanceof Error) {
    throw error;
  }

  throw new Error(String(error));
}

export interface CreateAriSyncWorkerOptions extends AriSyncProcessorDeps {
  readonly queueName?: string;
  readonly connection: ConnectionOptions;
  readonly concurrency?: number;
}

/**
 * Creates a BullMQ `Queue` for Channex ARI sync preconfigured with
 * 5x exponential backoff (`2s -> 4s -> 8s -> 16s -> 32s`).
 */
export function createAriSyncQueue(
  connection: ConnectionOptions,
  queueName: string = ARI_SYNC_QUEUE_NAME,
): Queue<AriSyncAnyJobData, AriSyncJobResult> {
  return new Queue<AriSyncAnyJobData, AriSyncJobResult>(queueName, {
    connection,
    defaultJobOptions: {
      attempts: ARI_SYNC_MAX_ATTEMPTS,
      backoff: {
        type: ARI_SYNC_BACKOFF_STRATEGY,
      },
    },
  });
}

/**
 * Creates a BullMQ `Worker` for Channex ARI sync using `ARI_SYNC_BACKOFF_STRATEGY`
 * (`2s -> 4s -> 8s -> 16s -> 32s`) and strict single-property / error routing.
 */
export function createAriSyncWorker(
  options: CreateAriSyncWorkerOptions,
): Worker<AriSyncAnyJobData, AriSyncJobResult> {
  const queueName = options.queueName ?? ARI_SYNC_QUEUE_NAME;
  const logger =
    options.logger ??
    createStandaloneLogger({ name: "proffkit-ari-sync-worker" });

  const worker = new Worker<AriSyncAnyJobData, AriSyncJobResult>(
    queueName,
    createAriSyncProcessor({ ...options, logger }),
    {
      connection: options.connection,
      concurrency: options.concurrency ?? 5,
      settings: {
        backoffStrategy: (attemptsMade) =>
          computeAriExponentialBackoffMs(attemptsMade),
      },
    },
  );

  worker.on("failed", (job, err) => {
    logger.error(
      {
        queue: queueName,
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        channex_property_id: job?.data?.channex_property_id,
        bucket: job?.data?.bucket,
        err,
      },
      "Channex ARI sync job failed",
    );
  });

  worker.on("error", (err) => {
    logger.error({ queue: queueName, err }, "Channex ARI sync worker error");
  });

  return worker;
}

export interface StartAriSyncWorkerOptions {
  readonly env?: AppEnvConfig;
  readonly queueName?: string;
  readonly concurrency?: number;
  readonly channexClient?: ChannexHttpClient;
  readonly dataSource?: AriSyncDataSource;
  readonly pushAri?: (jobData: AriSyncJobData) => Promise<unknown>;
  readonly onPoAlert?: (event: AriAuthHaltedAlertEvent) => Promise<void> | void;
  readonly onReprovisionRequired?: (
    event: AriReprovisionRequiredEvent,
  ) => Promise<void> | void;
  readonly onDeadLetter?: (event: AriDeadLetterEvent) => Promise<void> | void;
  readonly onHttpAudit?: (
    record: ChannexHttpAuditRecord,
  ) => Promise<void> | void;
  readonly onOwnerSseAlert?: (
    alert: AriOwnerSseAlertEvent,
  ) => Promise<void> | void;
  readonly logger?: Logger;
}

/**
 * Boots a standalone BullMQ ARI sync worker wired with the 4-layer `RedisChannexStateStore`
 * (8/min prop, 240/min route, 500/min global + 30s compare-and-delete FIFO locks),
 * `createChannexHttpClient`, and 0%-CPU delayed requeueing.
 */
export async function startAriSyncWorker(
  options: StartAriSyncWorkerOptions = {},
): Promise<{
  worker: Worker<AriSyncAnyJobData, AriSyncJobResult>;
  queue: Queue<AriSyncAnyJobData, AriSyncJobResult>;
  stateStore: RedisChannexStateStore;
  close: () => Promise<void>;
}> {
  const env = options.env ?? loadEnv();
  const logger =
    options.logger ??
    createStandaloneLogger({
      name: "proffkit-ari-sync-worker",
      level: env.LOG_LEVEL,
    });

  const governorConnection = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
  const workerConnection = governorConnection.duplicate();
  const stateStore = new RedisChannexStateStore(governorConnection);
  const queue = createAriSyncQueue(
    governorConnection,
    options.queueName ?? ARI_SYNC_QUEUE_NAME,
  );

  const channexClient =
    options.channexClient ??
    createChannexHttpClient(env.channex, {
      stateStore,
      routeErrors: true,
    });

  const pushAri =
    options.pushAri ??
    (async (jobData: AriSyncJobData): Promise<unknown> => {
      const endpoint =
        jobData.bucket === "avail"
          ? "/api/v1/availability"
          : "/api/v1/restrictions";
      return channexClient.post(
        endpoint,
        { values: jobData.values },
        {
          ariBucket: jobData.bucket,
          channexPropertyId: jobData.channex_property_id,
        },
      );
    });

  const worker = createAriSyncWorker({
    ...(options.queueName !== undefined
      ? { queueName: options.queueName }
      : {}),
    ...(options.concurrency !== undefined
      ? { concurrency: options.concurrency }
      : {}),
    connection: workerConnection,
    queue,
    stateStore,
    channexClient,
    pushAri,
    logger,
    ...(options.dataSource !== undefined
      ? { dataSource: options.dataSource }
      : {}),
    ...(options.onPoAlert !== undefined
      ? { onPoAlert: options.onPoAlert }
      : {}),
    ...(options.onReprovisionRequired !== undefined
      ? { onReprovisionRequired: options.onReprovisionRequired }
      : {}),
    ...(options.onDeadLetter !== undefined
      ? { onDeadLetter: options.onDeadLetter }
      : {}),
    ...(options.onHttpAudit !== undefined
      ? { onHttpAudit: options.onHttpAudit }
      : {}),
    ...(options.onOwnerSseAlert !== undefined
      ? { onOwnerSseAlert: options.onOwnerSseAlert }
      : {}),
  });

  await worker.waitUntilReady();

  const close = async (): Promise<void> => {
    await Promise.all([worker.close(), queue.close()]);
    workerConnection.disconnect();
    governorConnection.disconnect();
  };

  return { worker, queue, stateStore, close };
}
