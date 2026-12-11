import path from "node:path";
import { fileURLToPath } from "node:url";
import { createChannexHttpClient } from "@proffkit/channex-client";
import { AppError, RateLimitError } from "@proffkit/core";
import {
  type ConnectionOptions,
  type Job,
  type Queue,
  UnrecoverableError,
  Worker,
} from "bullmq";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import { type AppEnvConfig, loadEnv } from "./env.js";
import { createStandaloneLogger } from "./logger.js";
import {
  ARI_SYNC_QUEUE_NAME,
  type AriAuthHaltedAlertEvent,
  type AriDeadLetterEvent,
  type AriOwnerSseAlertEvent,
  type AriReprovisionRequiredEvent,
  type AriSyncAnyJobData,
  type AriSyncDataSource,
  type AriSyncJobData,
  type AriSyncJobResult,
  type ChannexHttpAuditRecord,
  createAriSyncQueue,
  createAriSyncWorker,
} from "./workers/ari-sync.worker.js";
import {
  BOOKING_INGEST_QUEUE_NAME,
  type BookingFeedHttpClient,
  type BookingIngestJobData,
  type BookingIngestStore,
  type BookingIngestWorkerJobResult,
  createBookingIngestWorker,
} from "./workers/booking-ingest.worker.js";
import { RedisChannexStateStore } from "./workers/redis-governor.js";

export {
  ARI_DEBOUNCE_DELAY_MS,
  ARI_LOCK_CONTENTION_DELAY_MS,
  ARI_PRIORITY_DEBOUNCE,
  ARI_PRIORITY_EXPRESS,
  ARI_PRIORITY_NIGHTLY,
  ARI_SYNC_BACKOFF_STRATEGY,
  ARI_SYNC_DEFAULT_JOB_OPTIONS,
  ARI_SYNC_MAX_ATTEMPTS,
  ARI_SYNC_QUEUE_NAME,
  type AriAuthHaltedAlertEvent,
  type AriDeadLetterEvent,
  type AriDirtyBatchJobData,
  AriDirtyBatchJobDataSchema,
  type AriDirtyScope,
  type AriOwnerSseAlertEvent,
  type AriReprovisionRequiredEvent,
  type AriSyncAnyJobData,
  type AriSyncDataSource,
  type AriSyncDelayQueueLike,
  type AriSyncJobData,
  AriSyncJobDataSchema,
  type AriSyncJobResult,
  type AriSyncLane,
  type AriSyncProcessorDeps,
  type AriSyncRemovableJobLike,
  type AriSyncValueItem,
  buildAriDebounceJobId,
  buildAriNightlyJobId,
  type ChannexHttpAuditRecord,
  type CreateAriSyncWorkerOptions,
  computeAriExponentialBackoffMs,
  computeRateLimitDelayMs,
  createAriSyncProcessor,
  createAriSyncQueue,
  createAriSyncWorker,
  type EnqueueAriDirtyBatchInput,
  type EnqueueAriDirtyBatchResult,
  enqueueAriDirtyBatch,
  type StartAriSyncWorkerOptions,
  startAriSyncWorker,
  validateSinglePropertyAriJob,
} from "./workers/ari-sync.worker.js";
export {
  assertAllowedBookingFeedPath,
  BOOKING_FEED_PATH,
  BOOKING_INGEST_BACKOFF_STRATEGY,
  BOOKING_INGEST_QUEUE_NAME,
  buildGlobalBookingFeedPath,
  createBookingIngestProcessor,
  createBookingIngestWorker,
  FORBIDDEN_CHANNEX_FEED_PATHS,
  ingestBookingRevisionsFeed,
} from "./workers/booking-ingest.worker.js";
export {
  ARI_FIFO_LOCK_RELEASE_LUA,
  ARI_RATE_LIMIT_LUA,
  RedisChannexStateStore,
  type RedisChannexStateStoreOptions,
  type RedisGovernorClient,
  resolveCooldownRedisKey,
} from "./workers/redis-governor.js";

export const CLOUD_WORKER_QUEUE_NAME = "proffkit-cloud-jobs" as const;
export const PROFFKIT_BACKOFF_STRATEGY = "proffkit-backoff" as const;

export interface CloudWorkerJobPayload {
  type: string;
  hotelId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Classifies errors thrown during BullMQ job execution:
 * - Non-429 4xx `AppError` (400 <= statusCode < 500 && statusCode !== 429) ->
 *   wrapped in BullMQ `UnrecoverableError` so BullMQ NEVER retries it.
 * - 429 `RateLimitError` -> returned as-is for delayed retry via backoff strategy.
 * - 5xx / unexpected errors -> returned as Error for exponential backoff retry.
 */
export function classifyWorkerError(error: unknown): Error {
  if (error instanceof UnrecoverableError) {
    return error;
  }

  if (error instanceof AppError) {
    if (
      error.statusCode >= 400 &&
      error.statusCode < 500 &&
      error.statusCode !== 429
    ) {
      return new UnrecoverableError(`[${error.code}] ${error.title}`);
    }
    return error;
  }

  if (error instanceof Error) {
    return error;
  }

  return new Error(String(error));
}

/**
 * Computes retry delay (ms) for retryable BullMQ errors:
 * - 429 `RateLimitError` -> linear delayed cooldown (5s, 10s, 15s... capped at 60s)
 * - 5xx / network errors -> exponential backoff (1s, 2s, 4s, 8s... capped at 60s)
 */
export function computeBackoffDelay(
  attemptsMade: number,
  error?: Error,
): number {
  const attempt = Math.max(1, attemptsMade);

  if (
    error instanceof RateLimitError ||
    (error instanceof AppError && error.statusCode === 429)
  ) {
    return Math.min(60_000, attempt * 5_000);
  }

  return Math.min(60_000, 1_000 * 2 ** (attempt - 1));
}

export type CloudWorkerJobHandler<
  TData = CloudWorkerJobPayload,
  TResult = unknown,
> = (job: Job<TData, TResult>) => Promise<TResult>;

/**
 * Wraps any BullMQ job handler with Proffkit error routing so non-429 4xx
 * errors immediately become `UnrecoverableError`.
 */
export function createJobProcessor<
  TData = CloudWorkerJobPayload,
  TResult = unknown,
>(
  handler: CloudWorkerJobHandler<TData, TResult>,
): (job: Job<TData, TResult>) => Promise<TResult> {
  return async (job: Job<TData, TResult>): Promise<TResult> => {
    try {
      return await handler(job);
    } catch (error) {
      throw classifyWorkerError(error);
    }
  };
}

export interface CreateCloudWorkerOptions<
  TData = CloudWorkerJobPayload,
  TResult = unknown,
> {
  queueName?: string;
  connection: ConnectionOptions;
  handler?: CloudWorkerJobHandler<TData, TResult>;
  concurrency?: number;
  logger?: Logger;
}

const defaultJobHandler: CloudWorkerJobHandler<
  CloudWorkerJobPayload,
  { processed: true; jobName: string }
> = async (job) => {
  return {
    processed: true,
    jobName: job.name,
  };
};

/**
 * Creates a standalone BullMQ Worker configured with `UnrecoverableError`
 * routing for non-429 4xx and exponential/429 backoff strategies.
 */
export function createCloudWorker<
  TData = CloudWorkerJobPayload,
  TResult = unknown,
>(options: CreateCloudWorkerOptions<TData, TResult>): Worker<TData, TResult> {
  const queueName = options.queueName ?? CLOUD_WORKER_QUEUE_NAME;
  const logger =
    options.logger ?? createStandaloneLogger({ name: "proffkit-worker" });
  const handler = (options.handler ??
    defaultJobHandler) as CloudWorkerJobHandler<TData, TResult>;

  const worker = new Worker<TData, TResult>(
    queueName,
    createJobProcessor(handler),
    {
      connection: options.connection,
      concurrency: options.concurrency ?? 5,
      settings: {
        backoffStrategy: (attemptsMade, _type, err) =>
          computeBackoffDelay(attemptsMade, err),
      },
    },
  );

  worker.on("failed", (job, err) => {
    logger.error(
      {
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        err,
      },
      "BullMQ job failed",
    );
  });

  worker.on("error", (err) => {
    logger.error({ err }, "BullMQ worker error");
  });

  return worker;
}

export interface StartWorkerOptions {
  readonly channexClient?: BookingFeedHttpClient;
  readonly pushAri?: (jobData: AriSyncJobData) => Promise<unknown>;
  readonly ariDataSource?: AriSyncDataSource;
  readonly bookingIngestStore?: BookingIngestStore;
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
}

const unconfiguredBookingIngestStore: BookingIngestStore = {
  async withTransaction() {
    throw new UnrecoverableError(
      "BookingIngestStore is not configured for standalone channex-booking-ingest worker",
    );
  },
};

export async function startWorker(
  envInput?: AppEnvConfig,
  options: StartWorkerOptions = {},
): Promise<{
  worker: Worker<CloudWorkerJobPayload, unknown>;
  ariSyncWorker: Worker<AriSyncAnyJobData, AriSyncJobResult>;
  bookingIngestWorker: Worker<
    BookingIngestJobData,
    BookingIngestWorkerJobResult
  >;
  ariSyncQueue: Queue<AriSyncAnyJobData, AriSyncJobResult>;
  channexStateStore: RedisChannexStateStore;
  close: () => Promise<void>;
}> {
  const env = envInput ?? loadEnv();
  const logger = createStandaloneLogger({
    name: "proffkit-worker",
    level: env.LOG_LEVEL,
  });

  const governorConnection = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
  const channexStateStore = new RedisChannexStateStore(governorConnection);

  const cloudWorkerConnection = governorConnection.duplicate();
  const ariWorkerConnection = governorConnection.duplicate();
  const bookingWorkerConnection = governorConnection.duplicate();

  const ariSyncQueue = createAriSyncQueue(governorConnection);
  const defaultChannexClient = createChannexHttpClient(env.channex, {
    stateStore: channexStateStore,
    routeErrors: true,
  });
  const channexClient = options.channexClient ?? defaultChannexClient;

  const pushAri =
    options.pushAri ??
    (async (jobData: AriSyncJobData): Promise<unknown> => {
      const endpoint =
        jobData.bucket === "avail"
          ? "/api/v1/availability"
          : "/api/v1/restrictions";
      if (options.channexClient !== undefined) {
        return options.channexClient.post(endpoint, { values: jobData.values });
      }
      return defaultChannexClient.post(
        endpoint,
        { values: jobData.values },
        {
          ariBucket: jobData.bucket,
          channexPropertyId: jobData.channex_property_id,
        },
      );
    });

  const worker = createCloudWorker({
    connection: cloudWorkerConnection,
    logger,
  });

  const ariSyncWorker = createAriSyncWorker({
    connection: ariWorkerConnection,
    queue: ariSyncQueue,
    stateStore: channexStateStore,
    channexClient: defaultChannexClient,
    pushAri,
    logger,
    ...(options.ariDataSource !== undefined
      ? { dataSource: options.ariDataSource }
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

  const bookingIngestWorker = createBookingIngestWorker({
    connection: bookingWorkerConnection,
    client: channexClient,
    store: options.bookingIngestStore ?? unconfiguredBookingIngestStore,
    logger,
  });

  await Promise.all([
    worker.waitUntilReady(),
    ariSyncWorker.waitUntilReady(),
    bookingIngestWorker.waitUntilReady(),
  ]);

  logger.info(
    {
      queue: CLOUD_WORKER_QUEUE_NAME,
      queues: [
        CLOUD_WORKER_QUEUE_NAME,
        ARI_SYNC_QUEUE_NAME,
        BOOKING_INGEST_QUEUE_NAME,
      ],
    },
    "Standalone BullMQ worker ready",
  );

  const close = async (): Promise<void> => {
    await Promise.all([
      worker.close(),
      ariSyncWorker.close(),
      bookingIngestWorker.close(),
      ariSyncQueue.close(),
    ]);
    cloudWorkerConnection.disconnect();
    ariWorkerConnection.disconnect();
    bookingWorkerConnection.disconnect();
    governorConnection.disconnect();
  };

  return {
    worker,
    ariSyncWorker,
    bookingIngestWorker,
    ariSyncQueue,
    channexStateStore,
    close,
  };
}

function isDirectEntrypoint(): boolean {
  const entryArg = process.argv[1];
  if (entryArg === undefined) {
    return false;
  }
  return (
    path.resolve(entryArg) === path.resolve(fileURLToPath(import.meta.url))
  );
}

if (isDirectEntrypoint()) {
  startWorker()
    .then(({ close }) => {
      const shutdown = (): void => {
        void close().finally(() => {
          process.exit(0);
        });
      };

      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `Failed to start BullMQ worker: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
