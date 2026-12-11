import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHotelOperationalDate } from "@proffkit/core";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import { type AppEnvConfig, loadEnv } from "./env.js";
import { createStandaloneLogger } from "./logger.js";
import { type CronJobName, redisKeys } from "./redis-keys.js";

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export interface CronRedisClient {
  set(
    key: string,
    value: string,
    expiryMode: "EX",
    ttlSeconds: number,
    nx: "NX",
  ): Promise<"OK" | null>;
  eval(
    script: string,
    numkeys: number,
    key: string,
    ownerId: string,
  ): Promise<unknown>;
}

export interface RunSingleInstanceJobOptions<TResult> {
  redis: CronRedisClient;
  jobName: CronJobName;
  lockTtlSeconds?: number;
  ownerId?: string;
  task: () => Promise<TResult>;
}

export type SingleInstanceJobOutcome<TResult> =
  | { executed: true; result: TResult }
  | { executed: false; reason: "lock_held" };

/**
 * Guarantees strictly single-instance execution across horizontally deployed
 * nodes using an atomic Redis NX EX lock keyed via `redisKeys.cronLock()`.
 */
export async function runSingleInstanceJob<TResult>(
  options: RunSingleInstanceJobOptions<TResult>,
): Promise<SingleInstanceJobOutcome<TResult>> {
  const lockKey = redisKeys.cronLock(options.jobName);
  const ownerId = options.ownerId ?? randomUUID();
  const lockTtlSeconds = options.lockTtlSeconds ?? 55;

  const acquired = await options.redis.set(
    lockKey,
    ownerId,
    "EX",
    lockTtlSeconds,
    "NX",
  );

  if (acquired !== "OK") {
    return { executed: false, reason: "lock_held" };
  }

  try {
    const result = await options.task();
    return { executed: true, result };
  } finally {
    await options.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, ownerId);
  }
}

/**
 * Computes the operational business date for a hotel's 02:00 AM Night Audit
 * strictly using `getHotelOperationalDate` from `@proffkit/core`.
 */
export function computeNightAuditOperationalDate(
  hotelTimezone: string,
  now?: Date | string | number,
): string {
  return getHotelOperationalDate(hotelTimezone, now);
}

export interface CronSchedulerOptions {
  redis: CronRedisClient;
  logger?: Logger;
  defaultTimezone?: string;
  feedPollIntervalMs?: number;
  nightAuditCheckIntervalMs?: number;
  r2BackupIntervalMs?: number;
}

export interface CronSchedulerHandle {
  runNightAuditStub: (
    hotelTimezone?: string,
    now?: Date,
  ) => Promise<SingleInstanceJobOutcome<{ operationalDate: string }>>;
  runFeedPollStub: () => Promise<
    SingleInstanceJobOutcome<{ polledAtMs: number }>
  >;
  runR2BackupStub: () => Promise<
    SingleInstanceJobOutcome<{ backupScheduledAtMs: number }>
  >;
  stop: () => void;
}

/**
 * Starts the strictly single-instance cron scheduler for:
 * - 02:00 AM Night Audit (using `getHotelOperationalDate`)
 * - 1-minute Channex `/feed` polling
 * - Periodic R2 backups
 */
export function createCronScheduler(
  options: CronSchedulerOptions,
): CronSchedulerHandle {
  const logger =
    options.logger ?? createStandaloneLogger({ name: "proffkit-cron" });
  const defaultTimezone = options.defaultTimezone ?? "Asia/Kolkata";
  const instanceId = randomUUID();

  const runNightAuditStub = async (
    hotelTimezone = defaultTimezone,
    now?: Date,
  ): Promise<SingleInstanceJobOutcome<{ operationalDate: string }>> => {
    return runSingleInstanceJob({
      redis: options.redis,
      jobName: "night_audit",
      lockTtlSeconds: 300,
      ownerId: instanceId,
      task: async () => {
        const operationalDate = computeNightAuditOperationalDate(
          hotelTimezone,
          now,
        );
        logger.info(
          { job: "night_audit", hotelTimezone, operationalDate },
          "Executed 02:00 AM Night Audit stub",
        );
        return { operationalDate };
      },
    });
  };

  const runFeedPollStub = async (): Promise<
    SingleInstanceJobOutcome<{ polledAtMs: number }>
  > => {
    return runSingleInstanceJob({
      redis: options.redis,
      jobName: "channex_feed_poll",
      lockTtlSeconds: 50,
      ownerId: instanceId,
      task: async () => {
        const polledAtMs = Date.now();
        logger.info(
          { job: "channex_feed_poll", polledAtMs },
          "Executed 1-minute Channex /feed polling stub",
        );
        return { polledAtMs };
      },
    });
  };

  const runR2BackupStub = async (): Promise<
    SingleInstanceJobOutcome<{ backupScheduledAtMs: number }>
  > => {
    return runSingleInstanceJob({
      redis: options.redis,
      jobName: "r2_backup",
      lockTtlSeconds: 600,
      ownerId: instanceId,
      task: async () => {
        const backupScheduledAtMs = Date.now();
        logger.info(
          { job: "r2_backup", backupScheduledAtMs },
          "Executed R2 backup stub",
        );
        return { backupScheduledAtMs };
      },
    });
  };

  const timers: NodeJS.Timeout[] = [];

  timers.push(
    setInterval(() => {
      void runFeedPollStub().catch((err: unknown) => {
        logger.error({ err, job: "channex_feed_poll" }, "Feed poll job failed");
      });
    }, options.feedPollIntervalMs ?? 60_000),
  );

  timers.push(
    setInterval(() => {
      void runNightAuditStub().catch((err: unknown) => {
        logger.error({ err, job: "night_audit" }, "Night audit job failed");
      });
    }, options.nightAuditCheckIntervalMs ?? 3_600_000),
  );

  timers.push(
    setInterval(() => {
      void runR2BackupStub().catch((err: unknown) => {
        logger.error({ err, job: "r2_backup" }, "R2 backup job failed");
      });
    }, options.r2BackupIntervalMs ?? 86_400_000),
  );

  return {
    runNightAuditStub,
    runFeedPollStub,
    runR2BackupStub,
    stop(): void {
      for (const timer of timers) {
        clearInterval(timer);
      }
      timers.length = 0;
    },
  };
}

export async function startCron(envInput?: AppEnvConfig): Promise<{
  scheduler: CronSchedulerHandle;
  close: () => Promise<void>;
}> {
  const env = envInput ?? loadEnv();
  const logger = createStandaloneLogger({
    name: "proffkit-cron",
    level: env.LOG_LEVEL,
  });
  const redis = new Redis(env.REDIS_URL);

  const scheduler = createCronScheduler({
    redis,
    logger,
  });

  logger.info("Single-instance cron scheduler started");

  const close = async (): Promise<void> => {
    scheduler.stop();
    redis.disconnect();
  };

  return { scheduler, close };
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
  startCron()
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
        `Failed to start cron scheduler: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
