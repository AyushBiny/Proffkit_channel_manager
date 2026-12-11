import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppError, RateLimitError } from "@proffkit/core";
import {
  type ConnectionOptions,
  type Job,
  UnrecoverableError,
  Worker,
} from "bullmq";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import { type AppEnvConfig, loadEnv } from "./env.js";
import { createStandaloneLogger } from "./logger.js";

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

export async function startWorker(envInput?: AppEnvConfig): Promise<{
  worker: Worker<CloudWorkerJobPayload, unknown>;
  close: () => Promise<void>;
}> {
  const env = envInput ?? loadEnv();
  const logger = createStandaloneLogger({
    name: "proffkit-worker",
    level: env.LOG_LEVEL,
  });

  const connection = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });

  const worker = createCloudWorker({
    connection,
    logger,
  });

  await worker.waitUntilReady();
  logger.info(
    { queue: CLOUD_WORKER_QUEUE_NAME },
    "Standalone BullMQ worker ready",
  );

  const close = async (): Promise<void> => {
    await worker.close();
    connection.disconnect();
  };

  return { worker, close };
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
