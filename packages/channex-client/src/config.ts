import { ValidationError } from "@proffkit/core";
import { z } from "zod";
import {
  CHANNEX_ARI_TIMEOUT_MS,
  CHANNEX_STANDARD_TIMEOUT_MS,
} from "./constants.js";

export const APP_ENVS = ["development", "staging", "production"] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export const CHANNEX_PRODUCTION_HOSTNAME = "app.channex.io" as const;
export const CHANNEX_STAGING_HOSTNAME = "staging.channex.io" as const;

export type ChannexAllowedHostname =
  | typeof CHANNEX_PRODUCTION_HOSTNAME
  | typeof CHANNEX_STAGING_HOSTNAME;

export interface ChannexConfigInput {
  appEnv: AppEnv;
  baseUrl: string;
  apiKey: string;
  defaultGroupId: string;
  ariTimeoutMs?: number;
  standardTimeoutMs?: number;
}

export interface ChannexConfig {
  readonly appEnv: AppEnv;
  readonly baseUrl: string;
  readonly hostname: ChannexAllowedHostname;
  readonly apiKey: string;
  readonly defaultGroupId: string;
  readonly ariTimeoutMs: number;
  readonly standardTimeoutMs: number;
}

const ChannexConfigInputSchema = z.object({
  appEnv: z.enum(APP_ENVS),
  baseUrl: z.string().trim().min(1, "CHANNEX_BASE_URL is required"),
  apiKey: z.string().trim().min(1, "CHANNEX_API_KEY is required"),
  defaultGroupId: z
    .string()
    .trim()
    .uuid("PROFFKIT_DEFAULT_CHANNEX_GROUP_ID must be a valid UUID"),
  ariTimeoutMs: z
    .number()
    .int("ariTimeoutMs must be a positive integer")
    .positive("ariTimeoutMs must be a positive integer")
    .default(CHANNEX_ARI_TIMEOUT_MS),
  standardTimeoutMs: z
    .number()
    .int("standardTimeoutMs must be a positive integer")
    .positive("standardTimeoutMs must be a positive integer")
    .default(CHANNEX_STANDARD_TIMEOUT_MS),
});

/**
 * Validates Channex environment configuration with strict hostname equality.
 * - `APP_ENV === "production"` requires exact hostname `app.channex.io` over `https:`.
 * - `APP_ENV === "development"` or `"staging"` requires exact hostname `staging.channex.io` over `https:`.
 * - Strips any trailing `/` and any trailing `/api/v1` from `baseUrl` so requests never double-prefix `/api/v1/api/v1/...`.
 */
export function createChannexConfig(input: ChannexConfigInput): ChannexConfig {
  const parsed = ChannexConfigInputSchema.safeParse(input);
  if (!parsed.success) {
    const details: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.length > 0 ? issue.path.join(".") : "_root";
      const existing = details[key];
      if (existing !== undefined) {
        existing.push(issue.message);
      } else {
        details[key] = [issue.message];
      }
    }
    throw new ValidationError("Invalid Channex configuration", details);
  }

  const {
    appEnv,
    baseUrl,
    apiKey,
    defaultGroupId,
    ariTimeoutMs,
    standardTimeoutMs,
  } = parsed.data;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch (err) {
    throw new ValidationError("Invalid CHANNEX_BASE_URL", {
      baseUrl: [
        err instanceof Error ? err.message : "Must be a valid HTTPS URL",
      ],
    });
  }

  if (parsedUrl.protocol !== "https:") {
    throw new ValidationError("CHANNEX_BASE_URL must use HTTPS", {
      baseUrl: [`Expected https: protocol, received "${parsedUrl.protocol}"`],
    });
  }

  if (parsedUrl.username !== "" || parsedUrl.password !== "") {
    throw new ValidationError("CHANNEX_BASE_URL must not contain credentials", {
      baseUrl: ["Embedded URL credentials are not allowed"],
    });
  }

  const expectedHostname: ChannexAllowedHostname =
    appEnv === "production"
      ? CHANNEX_PRODUCTION_HOSTNAME
      : CHANNEX_STAGING_HOSTNAME;

  if (parsedUrl.hostname !== expectedHostname) {
    throw new ValidationError("Channex hostname does not match APP_ENV", {
      baseUrl: [
        `For APP_ENV="${appEnv}", CHANNEX_BASE_URL hostname must strictly equal "${expectedHostname}", received "${parsedUrl.hostname}"`,
      ],
    });
  }

  const normalizedPathname = parsedUrl.pathname
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/i, "")
    .replace(/\/+$/, "");
  const normalizedBaseUrl = `${parsedUrl.origin}${normalizedPathname}`;

  return {
    appEnv,
    baseUrl: normalizedBaseUrl,
    hostname: expectedHostname,
    apiKey,
    defaultGroupId,
    ariTimeoutMs,
    standardTimeoutMs,
  };
}
