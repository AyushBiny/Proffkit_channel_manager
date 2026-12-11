import {
  type ChannexConfig,
  createChannexConfig,
} from "@proffkit/channex-client";
import { z } from "zod";

const RawEnvSchema = z.object({
  APP_ENV: z.enum(["development", "staging", "production"]),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  DATABASE_URL: z
    .string()
    .min(1, "DATABASE_URL is required")
    .refine(
      (val) => val.startsWith("postgres://") || val.startsWith("postgresql://"),
      "DATABASE_URL must be a postgres:// or postgresql:// connection string",
    ),
  REDIS_URL: z
    .string()
    .min(1, "REDIS_URL is required")
    .refine(
      (val) => val.startsWith("redis://") || val.startsWith("rediss://"),
      "REDIS_URL must be a redis:// or rediss:// connection string",
    ),
  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET must be at least 32 characters long"),
  ENCRYPTION_MASTER_KEY: z
    .string()
    .regex(
      /^[0-9a-fA-F]{64}$/,
      "ENCRYPTION_MASTER_KEY must be a 64-character hex string (32 bytes)",
    ),
  CHANNEX_BASE_URL: z.string().url("CHANNEX_BASE_URL must be a valid URL"),
  CHANNEX_API_KEY: z.string().min(1, "CHANNEX_API_KEY is required"),
  PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: z
    .string()
    .uuid("PROFFKIT_DEFAULT_CHANNEX_GROUP_ID must be a valid UUID"),
  CHANNEX_WEBHOOK_SECRET: z
    .string()
    .min(16, "CHANNEX_WEBHOOK_SECRET must be at least 16 characters long"),
  CASHFREE_WEBHOOK_SECRET: z.string().min(1).optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().min(1).optional(),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
});

export type AppEnvironment = z.infer<typeof RawEnvSchema>["APP_ENV"];

export interface AppEnvConfig {
  readonly APP_ENV: AppEnvironment;
  readonly NODE_ENV: "development" | "test" | "production";
  readonly DATABASE_URL: string;
  readonly REDIS_URL: string;
  readonly JWT_SECRET: string;
  readonly ENCRYPTION_MASTER_KEY: string;
  readonly CHANNEX_BASE_URL: string;
  readonly CHANNEX_API_KEY: string;
  readonly PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: string;
  readonly CHANNEX_WEBHOOK_SECRET: string;
  readonly CASHFREE_WEBHOOK_SECRET?: string | undefined;
  readonly RAZORPAY_WEBHOOK_SECRET?: string | undefined;
  readonly CORS_ALLOWED_ORIGINS?: string | undefined;
  readonly API_HOST: string;
  readonly API_PORT: number;
  readonly LOG_LEVEL:
    | "fatal"
    | "error"
    | "warn"
    | "info"
    | "debug"
    | "trace"
    | "silent";
  readonly channex: ChannexConfig;
}

/**
 * Deterministically validates all cloud-worker startup configuration.
 * Delegates Channex environment/hostname safety strictly to `createChannexConfig()`
 * (using `APP_ENV`, never `NODE_ENV`).
 */
export function parseEnv(
  rawEnv: Record<string, string | undefined>,
): AppEnvConfig {
  const parsed = RawEnvSchema.parse(rawEnv);

  const channex = createChannexConfig({
    appEnv: parsed.APP_ENV,
    baseUrl: parsed.CHANNEX_BASE_URL,
    apiKey: parsed.CHANNEX_API_KEY,
    defaultGroupId: parsed.PROFFKIT_DEFAULT_CHANNEX_GROUP_ID,
  });

  return Object.freeze({
    ...parsed,
    channex,
  });
}

/**
 * Reads `process.env` once at process boot and validates it through `parseEnv`.
 */
export function loadEnv(): AppEnvConfig {
  return parseEnv(process.env);
}
