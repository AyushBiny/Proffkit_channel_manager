import {
  CHANNEX_MAX_PAGES,
  CHANNEX_PAGE_LIMIT,
  ChannexAuthHaltedError,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  ChannexTransientError,
  preserveUnmaskedPii,
} from "@proffkit/channex-client";
import { AppError } from "@proffkit/core";
import {
  type ConnectionOptions,
  type Job,
  type JobsOptions,
  UnrecoverableError,
  Worker,
} from "bullmq";
import type { Logger } from "pino";
import { createStandaloneLogger } from "../logger.js";
import {
  computeAriExponentialBackoffMs,
  computeRateLimitDelayMs,
} from "./ari-sync.worker.js";

export const BOOKING_INGEST_QUEUE_NAME = "channex-booking-ingest" as const;
export const BOOKING_FEED_PATH = "/api/v1/booking_revisions/feed" as const;
export const FORBIDDEN_CHANNEX_FEED_PATHS = [
  "/messages",
  "/message_threads",
  "/live_feed",
] as const;

export const BOOKING_INGEST_BACKOFF_STRATEGY =
  "channex-booking-ingest-backoff" as const;

/**
 * Hard-blocks forbidden Channex polling endpoints (`/messages`, `/message_threads`,
 * `/live_feed`) and rejects ANY `filter[property_id]` query parameter so booking
 * feed polling is strictly global.
 */
export function assertAllowedBookingFeedPath(path: string): void {
  const trimmed = path.trim();
  if (trimmed.length === 0) {
    throw new UnrecoverableError("Channex booking feed path must not be empty");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://channex.invalid");
  } catch {
    throw new UnrecoverableError(
      `Invalid Channex booking feed path: "${path}"`,
    );
  }

  const normalizedPathname = decodeURIComponent(parsed.pathname).toLowerCase();
  const normalizedRaw = decodeURIComponent(trimmed).toLowerCase();

  for (const forbidden of FORBIDDEN_CHANNEX_FEED_PATHS) {
    if (
      normalizedPathname === forbidden ||
      normalizedPathname.endsWith(forbidden) ||
      normalizedPathname.includes(`${forbidden}/`) ||
      normalizedRaw.includes(forbidden)
    ) {
      throw new UnrecoverableError(
        `Forbidden Channex feed path "${forbidden}" is strictly blocked`,
      );
    }
  }

  for (const key of parsed.searchParams.keys()) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === "filter[property_id]" ||
      lowerKey.startsWith("filter[property_id]")
    ) {
      throw new UnrecoverableError(
        "Per-property booking feed polling (filter[property_id]) is forbidden; feed polling must be strictly global",
      );
    }
  }

  if (normalizedRaw.includes("filter[property_id]")) {
    throw new UnrecoverableError(
      "Per-property booking feed polling (filter[property_id]) is forbidden; feed polling must be strictly global",
    );
  }
}

/**
 * Builds a canonical global Channex booking revisions feed path with explicit
 * `pagination[page]` and `pagination[limit]` (default `100`) and zero `filter[property_id]`.
 */
export function buildGlobalBookingFeedPath(
  page: number,
  limit: number = CHANNEX_PAGE_LIMIT,
  basePath: string = BOOKING_FEED_PATH,
): string {
  assertAllowedBookingFeedPath(basePath);
  const safePage = Math.max(1, Math.trunc(page));
  const safeLimit = Math.min(
    CHANNEX_PAGE_LIMIT,
    Math.max(1, Math.trunc(limit)),
  );
  const separator = basePath.includes("?") ? "&" : "?";
  const fullPath = `${basePath}${separator}pagination[page]=${safePage}&pagination[limit]=${safeLimit}`;
  assertAllowedBookingFeedPath(fullPath);
  return fullPath;
}

export interface GuestPiiFields {
  readonly name?: string | null;
  readonly surname?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
}

export interface PersistedGuestPii {
  readonly name: string | null;
  readonly surname: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

export interface PersistedBookingRevision {
  readonly revision_id: string;
  readonly booking_id: string;
  readonly channex_property_id: string;
  readonly status?: string;
  readonly guest: PersistedGuestPii;
  readonly payload: Record<string, unknown>;
}

export interface BookingIngestTx {
  findExistingGuestPii(bookingId: string): Promise<GuestPiiFields | null>;
  upsertBookingRevision(record: PersistedBookingRevision): Promise<void>;
}

export interface BookingIngestStore {
  withTransaction<T>(fn: (tx: BookingIngestTx) => Promise<T>): Promise<T>;
}

export interface BookingFeedHttpResponse<T = unknown> {
  readonly status?: number;
  readonly ok?: boolean;
  readonly data: T;
}

export interface BookingFeedHttpClient {
  get<T = unknown>(path: string): Promise<BookingFeedHttpResponse<T>>;
  post<T = unknown>(
    path: string,
    body?: unknown,
  ): Promise<BookingFeedHttpResponse<T>>;
}

export interface ChannexBookingCustomerPayload {
  readonly name?: string | null;
  readonly surname?: string | null;
  readonly email?: string | null;
  readonly mail?: string | null;
  readonly phone?: string | null;
  readonly [key: string]: unknown;
}

export interface ChannexBookingRevisionPayload {
  readonly id?: string;
  readonly revision_id?: string;
  readonly booking_id?: string;
  readonly property_id?: string;
  readonly status?: string;
  readonly customer?: ChannexBookingCustomerPayload | null;
  readonly attributes?: {
    readonly id?: string;
    readonly revision_id?: string;
    readonly booking_id?: string;
    readonly property_id?: string;
    readonly status?: string;
    readonly customer?: ChannexBookingCustomerPayload | null;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface ChannexBookingFeedResponse {
  readonly data?: readonly ChannexBookingRevisionPayload[];
  readonly meta?: {
    readonly page?: number;
    readonly limit?: number;
    readonly total?: number;
    readonly [key: string]: unknown;
  };
}

export interface BookingIngestJobData {
  readonly feedPath?: string;
  readonly maxPages?: number;
  readonly correlation_id?: string;
}

export interface BookingIngestResult {
  readonly pagesFetched: number;
  readonly revisionsCommitted: number;
  readonly revisionsAcked: number;
  readonly revisionIds: readonly string[];
}

export interface IngestBookingRevisionsFeedDeps {
  readonly client: BookingFeedHttpClient;
  readonly store: BookingIngestStore;
  readonly feedPath?: string;
  readonly maxPages?: number;
  readonly logger?: Logger;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNullableString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value;
}

function normalizeBookingRevision(raw: ChannexBookingRevisionPayload): {
  revisionId: string;
  bookingId: string;
  channexPropertyId: string;
  status: string | undefined;
  incomingGuest: PersistedGuestPii;
} {
  const attrs = raw.attributes;
  const revisionId =
    asNonEmptyString(raw.id) ??
    asNonEmptyString(raw.revision_id) ??
    asNonEmptyString(attrs?.id) ??
    asNonEmptyString(attrs?.revision_id);

  if (revisionId === undefined) {
    throw new UnrecoverableError(
      "Channex booking revision is missing a valid revision id",
    );
  }

  const bookingId =
    asNonEmptyString(attrs?.booking_id) ??
    asNonEmptyString(raw.booking_id) ??
    revisionId;

  const channexPropertyId =
    asNonEmptyString(attrs?.property_id) ??
    asNonEmptyString(raw.property_id) ??
    "";

  const status =
    asNonEmptyString(attrs?.status) ?? asNonEmptyString(raw.status);

  const customer = attrs?.customer ?? raw.customer ?? null;
  const incomingGuest: PersistedGuestPii = {
    name: asNullableString(customer?.name),
    surname: asNullableString(customer?.surname),
    email: asNullableString(customer?.email ?? customer?.mail),
    phone: asNullableString(customer?.phone),
  };

  return {
    revisionId,
    bookingId,
    channexPropertyId,
    status,
    incomingGuest,
  };
}

/**
 * Polls Channex's global booking revisions feed (`GET /api/v1/booking_revisions/feed`)
 * with strict Commit-Before-ACK discipline and `"***"` PII masking preservation.
 *
 * Security & durability invariants:
 * - Strictly global polling (zero `filter[property_id]`, hard-blocks forbidden paths).
 * - `pagination[limit]=100`, capped at `CHANNEX_MAX_PAGES` (50).
 * - For each revision: `store.withTransaction(...)` MUST resolve (DB COMMIT) BEFORE
 *   `POST /api/v1/booking_revisions/{revision_id}/ack` is ever invoked.
 * - Never logs raw pre-ACK booking JSON, guest PII, or `user-api-key`.
 */
export async function ingestBookingRevisionsFeed(
  deps: IngestBookingRevisionsFeedDeps,
): Promise<BookingIngestResult> {
  const feedPath = deps.feedPath ?? BOOKING_FEED_PATH;
  assertAllowedBookingFeedPath(feedPath);

  const requestedMaxPages = deps.maxPages ?? CHANNEX_MAX_PAGES;
  const maxPages = Math.min(
    CHANNEX_MAX_PAGES,
    Math.max(1, Math.trunc(requestedMaxPages)),
  );

  let pagesFetched = 0;
  let revisionsCommitted = 0;
  let revisionsAcked = 0;
  const revisionIds: string[] = [];

  for (let page = 1; page <= maxPages; page += 1) {
    const requestPath = buildGlobalBookingFeedPath(
      page,
      CHANNEX_PAGE_LIMIT,
      feedPath,
    );
    const response =
      await deps.client.get<ChannexBookingFeedResponse>(requestPath);
    pagesFetched += 1;

    const revisions = Array.isArray(response.data?.data)
      ? response.data.data
      : [];

    for (const rawRevision of revisions) {
      const {
        revisionId,
        bookingId,
        channexPropertyId,
        status,
        incomingGuest,
      } = normalizeBookingRevision(rawRevision);

      // Step 1: Persist & COMMIT in local DB transaction BEFORE acknowledging Channex.
      await deps.store.withTransaction(async (tx) => {
        const existingPii = await tx.findExistingGuestPii(bookingId);
        const mergedGuest: PersistedGuestPii = {
          name:
            preserveUnmaskedPii(
              existingPii?.name ?? null,
              incomingGuest.name,
            ) ?? null,
          surname:
            preserveUnmaskedPii(
              existingPii?.surname ?? null,
              incomingGuest.surname,
            ) ?? null,
          email:
            preserveUnmaskedPii(
              existingPii?.email ?? null,
              incomingGuest.email,
            ) ?? null,
          phone:
            preserveUnmaskedPii(
              existingPii?.phone ?? null,
              incomingGuest.phone,
            ) ?? null,
        };

        const record: PersistedBookingRevision =
          status !== undefined
            ? {
                revision_id: revisionId,
                booking_id: bookingId,
                channex_property_id: channexPropertyId,
                status,
                guest: mergedGuest,
                payload: rawRevision as Record<string, unknown>,
              }
            : {
                revision_id: revisionId,
                booking_id: bookingId,
                channex_property_id: channexPropertyId,
                guest: mergedGuest,
                payload: rawRevision as Record<string, unknown>,
              };

        await tx.upsertBookingRevision(record);
      });

      revisionsCommitted += 1;

      // Step 2: STRICTLY AFTER DB transaction commit resolves, ACK the revision in Channex.
      const ackPath = `/api/v1/booking_revisions/${encodeURIComponent(revisionId)}/ack`;
      await deps.client.post(ackPath);
      revisionsAcked += 1;
      revisionIds.push(revisionId);
    }

    const total = response.data?.meta?.total;
    if (
      revisions.length === 0 ||
      revisions.length < CHANNEX_PAGE_LIMIT ||
      (typeof total === "number" && page * CHANNEX_PAGE_LIMIT >= total)
    ) {
      break;
    }
  }

  deps.logger?.info(
    {
      pagesFetched,
      revisionsCommitted,
      revisionsAcked,
    },
    "Channex global booking revisions feed ingest completed",
  );

  return {
    pagesFetched,
    revisionsCommitted,
    revisionsAcked,
    revisionIds,
  };
}

export interface BookingIngestDelayQueueLike {
  add(
    name: string,
    data: BookingIngestJobData,
    opts?: JobsOptions,
  ): Promise<unknown>;
}

export type BookingIngestWorkerJobResult =
  | BookingIngestResult
  | {
      readonly status: "requeued_delayed";
      readonly delayMs: number;
      readonly retryAfterSeconds: number;
    };

export interface BookingIngestProcessorDeps {
  readonly client: BookingFeedHttpClient;
  readonly store: BookingIngestStore;
  readonly queue?: BookingIngestDelayQueueLike;
  readonly scheduleDelayed?: (
    data: BookingIngestJobData,
    delayMs: number,
    error: ChannexRateLimitError,
    jobName: string,
  ) => Promise<unknown>;
  readonly onPoAlert?: (error: ChannexAuthHaltedError) => Promise<void> | void;
  readonly logger?: Logger;
}

export function createBookingIngestProcessor(
  deps: BookingIngestProcessorDeps,
): (
  job: Job<BookingIngestJobData, BookingIngestWorkerJobResult>,
) => Promise<BookingIngestWorkerJobResult> {
  return async (
    job: Job<BookingIngestJobData, BookingIngestWorkerJobResult>,
  ): Promise<BookingIngestWorkerJobResult> => {
    const jobData = job.data ?? {};
    const ingestDeps: IngestBookingRevisionsFeedDeps = {
      client: deps.client,
      store: deps.store,
      ...(jobData.feedPath !== undefined ? { feedPath: jobData.feedPath } : {}),
      ...(jobData.maxPages !== undefined ? { maxPages: jobData.maxPages } : {}),
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    };

    try {
      return await ingestBookingRevisionsFeed(ingestDeps);
    } catch (error: unknown) {
      if (error instanceof UnrecoverableError) {
        throw error;
      }

      if (error instanceof ChannexRateLimitError) {
        const delayMs = computeRateLimitDelayMs(error.retryAfterSeconds);
        const jobName = job.name || "booking-feed-poll";

        if (deps.scheduleDelayed !== undefined) {
          await deps.scheduleDelayed(jobData, delayMs, error, jobName);
          return {
            status: "requeued_delayed",
            delayMs,
            retryAfterSeconds: error.retryAfterSeconds,
          };
        }

        if (deps.queue !== undefined) {
          await deps.queue.add(jobName, jobData, { delay: delayMs });
          return {
            status: "requeued_delayed",
            delayMs,
            retryAfterSeconds: error.retryAfterSeconds,
          };
        }

        throw error;
      }

      if (error instanceof ChannexTransientError) {
        throw error;
      }

      if (error instanceof ChannexAuthHaltedError) {
        await deps.onPoAlert?.(error);
        throw new UnrecoverableError(`[${error.code}] ${error.title}`);
      }

      if (
        error instanceof ChannexReprovisionRequiredError ||
        error instanceof ChannexNonRetryableError
      ) {
        throw new UnrecoverableError(`[${error.code}] ${error.title}`);
      }

      if (
        error instanceof AppError &&
        error.statusCode >= 400 &&
        error.statusCode < 500 &&
        error.statusCode !== 429
      ) {
        throw new UnrecoverableError(`[${error.code}] ${error.title}`);
      }

      if (error instanceof Error) {
        throw error;
      }

      throw new Error(String(error));
    }
  };
}

export interface CreateBookingIngestWorkerOptions
  extends BookingIngestProcessorDeps {
  readonly queueName?: string;
  readonly connection: ConnectionOptions;
  readonly concurrency?: number;
}

/**
 * Creates a BullMQ `Worker` for Channex global booking feed ingestion.
 */
export function createBookingIngestWorker(
  options: CreateBookingIngestWorkerOptions,
): Worker<BookingIngestJobData, BookingIngestWorkerJobResult> {
  const queueName = options.queueName ?? BOOKING_INGEST_QUEUE_NAME;
  const logger =
    options.logger ??
    createStandaloneLogger({ name: "proffkit-booking-ingest-worker" });

  const worker = new Worker<BookingIngestJobData, BookingIngestWorkerJobResult>(
    queueName,
    createBookingIngestProcessor({ ...options, logger }),
    {
      connection: options.connection,
      concurrency: options.concurrency ?? 1,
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
        err,
      },
      "Channex booking ingest job failed",
    );
  });

  worker.on("error", (err) => {
    logger.error(
      { queue: queueName, err },
      "Channex booking ingest worker error",
    );
  });

  return worker;
}
