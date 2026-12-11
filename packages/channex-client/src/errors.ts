import {
  AppError,
  ConflictError,
  ForbiddenError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
} from "@proffkit/core";
import type { z } from "zod";
import type { ChannexHttpResponse } from "./http.js";
import type { ChannexAriBucket } from "./rate-limit.js";

/**
 * Thrown when Channex rejects requests with HTTP 401 (invalid/revoked API key)
 * or when the distributed `auth_halted` circuit breaker is tripped.
 */
export class ChannexAuthHaltedError extends AppError {
  constructor(
    message = "Channex API authentication halted (HTTP 401); credential rotation required",
    details?: unknown,
  ) {
    super(401, "CHANNEX_AUTH_HALTED", message, details);
  }
}

export interface ChannexRateLimitErrorOptions {
  readonly message?: string;
  readonly bucket?: ChannexAriBucket;
  readonly propertyId?: string;
  readonly retryAfterSeconds: number;
  readonly details?: unknown;
}

/**
 * Thrown when a local ARI rate-limit bucket, active cooldown, or Channex HTTP 429 response
 * requires delaying the job rather than burning retry attempts.
 */
export class ChannexRateLimitError extends AppError {
  readonly bucket?: ChannexAriBucket;
  readonly propertyId?: string;
  readonly retryAfterSeconds: number;

  constructor(options: ChannexRateLimitErrorOptions) {
    const retryAfterSeconds = Math.max(1, Math.ceil(options.retryAfterSeconds));
    const message =
      options.message ??
      `Channex rate limit active; retry after ${retryAfterSeconds}s`;
    super(429, "CHANNEX_RATE_LIMITED", message, options.details);
    if (options.bucket !== undefined) {
      this.bucket = options.bucket;
    }
    if (options.propertyId !== undefined) {
      this.propertyId = options.propertyId;
    }
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface ChannexReprovisionRequiredErrorOptions {
  readonly message?: string;
  readonly channexPropertyId?: string;
  readonly details?: unknown;
}

/**
 * Thrown when Channex responds with HTTP 404 for a mapped property/resource,
 * indicating external deletion and requiring reprovisioning.
 */
export class ChannexReprovisionRequiredError extends AppError {
  readonly channexPropertyId?: string;

  constructor(options: ChannexReprovisionRequiredErrorOptions = {}) {
    const message =
      options.message ??
      (options.channexPropertyId !== undefined
        ? `Channex property "${options.channexPropertyId}" not found (HTTP 404); reprovision required`
        : "Channex resource not found (HTTP 404); reprovision required");
    super(404, "CHANNEX_REPROVISION_REQUIRED", message, options.details);
    if (options.channexPropertyId !== undefined) {
      this.channexPropertyId = options.channexPropertyId;
    }
  }
}

/**
 * Thrown for permanent client/payload errors (HTTP 400, 403, 422, etc.)
 * that must never be retried blindly.
 */
export class ChannexNonRetryableError extends AppError {
  constructor(statusCode: number, message: string, details?: unknown) {
    super(statusCode, "CHANNEX_NON_RETRYABLE", message, details);
  }
}

export interface ChannexTransientErrorOptions {
  readonly statusCode?: number;
  readonly message: string;
  readonly details?: unknown;
  readonly cause?: unknown;
}

/**
 * Thrown for transient network, timeout (408/AbortError), or Channex 5xx errors
 * eligible for BullMQ exponential backoff retries.
 */
export class ChannexTransientError extends AppError {
  override readonly cause?: unknown;

  constructor(options: ChannexTransientErrorOptions) {
    super(
      options.statusCode ?? 503,
      "CHANNEX_TRANSIENT",
      options.message,
      options.details,
    );
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/**
 * Converts a ZodError into Proffkit's canonical per-field `Record<string, string[]>` details map
 * and throws a 422 `ValidationError` before any network request can be issued.
 */
export function parseChannexInput<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  input: unknown,
  errorTitle: string,
): z.output<TSchema> {
  const parsed = schema.safeParse(input);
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
    throw new ValidationError(errorTitle, details);
  }
  return parsed.data;
}

function extractChannexErrorMessage(data: unknown, fallback: string): string {
  if (typeof data === "object" && data !== null) {
    const record = data as Record<string, unknown>;
    const errors = record.errors;
    if (typeof errors === "object" && errors !== null) {
      const errObj = errors as Record<string, unknown>;
      if (typeof errObj.title === "string" && errObj.title.trim().length > 0) {
        return errObj.title;
      }
      if (
        typeof errObj.message === "string" &&
        errObj.message.trim().length > 0
      ) {
        return errObj.message;
      }
    }
    if (
      typeof record.message === "string" &&
      record.message.trim().length > 0
    ) {
      return record.message;
    }
  }
  return fallback;
}

/**
 * Throws a structured `@proffkit/core` AppError subclass when Channex returns a non-2xx response.
 */
export function assertChannexResponseOk<T>(
  response: ChannexHttpResponse<T>,
  context: string,
): ChannexHttpResponse<T> {
  if (response.ok) {
    return response;
  }

  const message = extractChannexErrorMessage(
    response.data,
    `${context} failed with HTTP ${response.status}`,
  );

  if (response.status === 401) {
    throw new UnauthorizedError(message, response.data);
  }
  if (response.status === 403) {
    throw new ForbiddenError(message, response.data);
  }
  if (response.status === 409) {
    throw new ConflictError(message, response.data);
  }
  if (response.status === 422) {
    throw new ValidationError(message, response.data);
  }
  if (response.status === 429) {
    throw new RateLimitError(message, response.data);
  }

  throw new AppError(
    response.status >= 400 ? response.status : 502,
    "CHANNEX_API_ERROR",
    message,
    response.data,
  );
}

/**
 * Translates Channex DELETE responses, mapping HTTP 422 (mapped to active channels or
 * referenced by dependent entities) strictly to `ConflictError` (409) without retrying.
 */
export function assertChannexDeleteOk<T>(
  response: ChannexHttpResponse<T>,
  entityLabel: string,
  conflictCode = "CHANNEX_ENTITY_MAPPED_CONFLICT",
): ChannexHttpResponse<T> {
  if (response.ok) {
    return response;
  }

  if (response.status === 422) {
    const message = extractChannexErrorMessage(
      response.data,
      `Cannot delete Channex ${entityLabel}: entity is mapped to an active channel or locked by dependent records`,
    );
    throw new ConflictError(message, response.data, conflictCode);
  }

  return assertChannexResponseOk(response, `Delete Channex ${entityLabel}`);
}

/**
 * Extracts the Channex resource `id` from a standard JSON:API `{ data: { id } }` envelope.
 */
export function extractChannexResourceId(
  data: unknown,
  entityLabel: string,
): string {
  if (typeof data === "object" && data !== null) {
    const root = data as Record<string, unknown>;
    const dataNode = root.data;
    if (typeof dataNode === "object" && dataNode !== null) {
      const resource = dataNode as Record<string, unknown>;
      if (typeof resource.id === "string" && resource.id.trim().length > 0) {
        return resource.id;
      }
      const attributes = resource.attributes;
      if (typeof attributes === "object" && attributes !== null) {
        const attrObj = attributes as Record<string, unknown>;
        if (typeof attrObj.id === "string" && attrObj.id.trim().length > 0) {
          return attrObj.id;
        }
      }
    }
  }

  throw new AppError(
    502,
    "CHANNEX_INVALID_RESPONSE",
    `Channex ${entityLabel} response did not contain a valid resource id`,
    data,
  );
}
