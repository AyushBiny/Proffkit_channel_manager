import { AppError } from "@proffkit/core";
import type { ChannexConfig } from "./config.js";
import { CHANNEX_MAX_PAGES, CHANNEX_PAGE_LIMIT } from "./constants.js";
import {
  ChannexAuthHaltedError,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  ChannexTransientError,
} from "./errors.js";
import {
  type ChannexAriBucket,
  type ChannexStateStore,
  getRequiredCooldownSeconds,
  parseRateLimitHeader,
} from "./rate-limit.js";

export type FetchLike = typeof fetch;

export type ChannexHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Strict, PII-free, credential-free audit record emitted per Channex request.
 * Never includes headers, `user-api-key`, request bodies, or response bodies.
 */
export interface ChannexAuditMetadata {
  readonly status: number | null;
  readonly url: string;
  readonly duration_ms: number;
  readonly channex_property_id: string | null;
  readonly error_code: string | null;
}

export interface ChannexHttpClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly stateStore?: ChannexStateStore;
  readonly onAudit?: (meta: ChannexAuditMetadata) => void;
  readonly routeErrors?: boolean;
}

export interface ChannexRequestOptions {
  method?: ChannexHttpMethod;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  ariBucket?: ChannexAriBucket;
  channexPropertyId?: string;
  timeoutMs?: number;
  routeErrors?: boolean;
}

export interface ChannexHttpResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  data: T;
}

export interface HandleChannexResponseContext {
  readonly stateStore?: ChannexStateStore;
  readonly ariBucket?: ChannexAriBucket;
  readonly channexPropertyId?: string;
}

export interface ChannexPaginatedMeta {
  readonly total?: number;
  readonly page?: number;
  readonly limit?: number;
}

export interface ChannexPaginatedEnvelope<TItem = unknown> {
  readonly data?: TItem[];
  readonly meta?: ChannexPaginatedMeta;
}

export interface FetchAllChannexPagesOptions
  extends Omit<ChannexRequestOptions, "method" | "body"> {
  readonly limit?: number;
  readonly maxPages?: number;
}

export interface FetchAllChannexPagesResult<TItem = unknown> {
  readonly items: TItem[];
  readonly pagesFetched: number;
  readonly total: number | null;
  readonly truncated: boolean;
}

export interface ChannexHttpClient {
  readonly config: ChannexConfig;
  request<T = unknown>(
    path: string,
    options?: ChannexRequestOptions,
  ): Promise<ChannexHttpResponse<T>>;
  get<T = unknown>(
    path: string,
    options?: Omit<ChannexRequestOptions, "method" | "body">,
  ): Promise<ChannexHttpResponse<T>>;
  post<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ChannexRequestOptions, "method" | "body">,
  ): Promise<ChannexHttpResponse<T>>;
  put<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ChannexRequestOptions, "method" | "body">,
  ): Promise<ChannexHttpResponse<T>>;
  delete<T = unknown>(
    path: string,
    options?: Omit<ChannexRequestOptions, "method" | "body">,
  ): Promise<ChannexHttpResponse<T>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildChannexUrl(baseUrl: string, path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${baseUrl}${normalizedPath}`;
}

function appendPaginationQuery(
  path: string,
  page: number,
  limit: number,
): string {
  const separator =
    path.endsWith("?") || path.endsWith("&")
      ? ""
      : path.includes("?")
        ? "&"
        : "?";
  return `${path}${separator}pagination[page]=${page}&pagination[limit]=${limit}`;
}

async function parseResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204) {
    return null;
  }

  if (typeof response.text === "function") {
    const rawText = await response.text();
    if (rawText.trim().length === 0) {
      return null;
    }
    try {
      return JSON.parse(rawText) as unknown;
    } catch (_err) {
      return rawText;
    }
  }

  if (typeof response.json === "function") {
    return (await response.json()) as unknown;
  }

  return null;
}

function extractMessageFromBody(data: unknown): string | undefined {
  if (!isRecord(data)) {
    return undefined;
  }
  const errors = data.errors;
  if (isRecord(errors)) {
    if (typeof errors.title === "string" && errors.title.trim().length > 0) {
      return errors.title.trim();
    }
    if (
      typeof errors.message === "string" &&
      errors.message.trim().length > 0
    ) {
      return errors.message.trim();
    }
    if (typeof errors.detail === "string" && errors.detail.trim().length > 0) {
      return errors.detail.trim();
    }
  }
  if (typeof data.message === "string" && data.message.trim().length > 0) {
    return data.message.trim();
  }
  return undefined;
}

function extractErrorsDetails(data: unknown): unknown {
  if (isRecord(data)) {
    if (isRecord(data.errors) && data.errors.details !== undefined) {
      return data.errors.details;
    }
    if (data.details !== undefined) {
      return data.details;
    }
  }
  return data;
}

function extractRateLimitDetailsObject(
  data: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(data)) {
    return undefined;
  }
  if (isRecord(data.errors) && isRecord(data.errors.details)) {
    return data.errors.details;
  }
  if (isRecord(data.details)) {
    return data.details;
  }
  return undefined;
}

function parsePositiveSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.ceil(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const parsed = Number.parseFloat(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.ceil(parsed);
      }
    }
  }
  return undefined;
}

function parseRetryAfterSeconds(
  detailsRetryAfter: unknown,
  retryAfterHeader: string | null,
): number {
  const fromDetails = parsePositiveSeconds(detailsRetryAfter);
  if (fromDetails !== undefined) {
    return fromDetails;
  }

  if (retryAfterHeader !== null) {
    const fromHeaderNum = parsePositiveSeconds(retryAfterHeader);
    if (fromHeaderNum !== undefined) {
      return fromHeaderNum;
    }
    const parsedDateMs = Date.parse(retryAfterHeader);
    if (Number.isFinite(parsedDateMs)) {
      const deltaSeconds = Math.ceil((parsedDateMs - Date.now()) / 1000);
      if (deltaSeconds > 0) {
        return deltaSeconds;
      }
    }
  }

  return 1;
}

function toTransientFetchError(
  err: unknown,
  timeoutMs: number,
): ChannexTransientError {
  if (err instanceof ChannexTransientError) {
    return err;
  }
  if (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  ) {
    return new ChannexTransientError({
      statusCode: 408,
      message: `Channex request timed out or aborted after ${timeoutMs}ms`,
      cause: err,
    });
  }
  return new ChannexTransientError({
    statusCode: 503,
    message:
      err instanceof Error
        ? `Channex network error: ${err.message}`
        : "Channex network error",
    cause: err,
  });
}

/**
 * Routes a Channex HTTP response through dynamic rate-limit header inspection,
 * auth-halted circuit breaking, scoped vs global 429 cooldown updates, and
 * typed error classification (`ChannexAuthHaltedError`, `ChannexReprovisionRequiredError`,
 * `ChannexRateLimitError`, `ChannexNonRetryableError`, `ChannexTransientError`).
 */
export async function handleChannexResponse<T>(
  response: ChannexHttpResponse<T>,
  context: HandleChannexResponseContext = {},
): Promise<ChannexHttpResponse<T>> {
  const { stateStore, ariBucket, channexPropertyId } = context;

  if (response.status >= 200 && response.status < 300) {
    const rateLimitEntries = parseRateLimitHeader(
      response.headers.get("RateLimit"),
    );
    const requiredCooldownSeconds =
      getRequiredCooldownSeconds(rateLimitEntries);
    if (requiredCooldownSeconds > 0 && stateStore !== undefined) {
      await stateStore.setCooldown(
        { kind: "global" },
        requiredCooldownSeconds * 1000,
      );
    }
    return response;
  }

  const extractedMessage = extractMessageFromBody(response.data);

  if (response.status === 401) {
    if (stateStore !== undefined) {
      await stateStore.tripAuthHalted();
    }
    throw new ChannexAuthHaltedError(extractedMessage, response.data);
  }

  if (response.status === 404) {
    throw new ChannexReprovisionRequiredError({
      ...(channexPropertyId !== undefined ? { channexPropertyId } : {}),
      ...(extractedMessage !== undefined ? { message: extractedMessage } : {}),
      details: response.data,
    });
  }

  if (response.status === 429) {
    const rateLimitDetails = extractRateLimitDetailsObject(response.data);
    const detailsId =
      rateLimitDetails !== undefined &&
      typeof rateLimitDetails.id === "string" &&
      rateLimitDetails.id.trim().length > 0
        ? rateLimitDetails.id.trim()
        : undefined;

    const retryAfterSeconds = parseRetryAfterSeconds(
      rateLimitDetails?.retry_after,
      response.headers.get("Retry-After"),
    );
    const cooldownMs = (retryAfterSeconds + 1) * 1000;

    if (stateStore !== undefined) {
      if (detailsId !== undefined && ariBucket !== undefined) {
        await stateStore.setCooldown(
          {
            kind: "property",
            bucket: ariBucket,
            channexPropertyId: detailsId,
          },
          cooldownMs,
        );
      } else {
        await stateStore.setCooldown({ kind: "global" }, cooldownMs);
      }
    }

    const effectivePropertyId = detailsId ?? channexPropertyId;
    throw new ChannexRateLimitError({
      ...(detailsId !== undefined && ariBucket !== undefined
        ? { bucket: ariBucket }
        : {}),
      ...(effectivePropertyId !== undefined
        ? { propertyId: effectivePropertyId }
        : {}),
      retryAfterSeconds,
      details: rateLimitDetails ?? response.data,
    });
  }

  if (response.status >= 400 && response.status < 500) {
    const details = extractErrorsDetails(response.data);
    throw new ChannexNonRetryableError(
      response.status,
      extractedMessage ?? `Channex request failed with HTTP ${response.status}`,
      details,
    );
  }

  throw new ChannexTransientError({
    statusCode: response.status >= 500 ? response.status : 503,
    message:
      extractedMessage ?? `Channex upstream error (HTTP ${response.status})`,
    details: response.data,
  });
}

/**
 * Native `fetch` Channex HTTP gateway injecting `user-api-key`, `Content-Type: application/json`,
 * per-request `AbortSignal.timeout`, pre-flight auth/cooldown/ARI-slot gating, dynamic `RateLimit`
 * header cooldowns, typed error routing, and PII-free audit metadata emission.
 *
 * Fully backward-compatible with Phase I/02 callers:
 * - `createChannexHttpClient(config, fetchImpl?)`
 * - `createChannexHttpClient(config, fetchImpl, options)`
 * - `createChannexHttpClient(config, options)`
 */
export function createChannexHttpClient(
  config: ChannexConfig,
  fetchImpl?: FetchLike,
  options?: ChannexHttpClientOptions,
): ChannexHttpClient;
export function createChannexHttpClient(
  config: ChannexConfig,
  options?: ChannexHttpClientOptions,
): ChannexHttpClient;
export function createChannexHttpClient(
  config: ChannexConfig,
  fetchOrOptions?: FetchLike | ChannexHttpClientOptions,
  maybeOptions?: ChannexHttpClientOptions,
): ChannexHttpClient {
  let fetchImpl: FetchLike;
  let clientOptions: ChannexHttpClientOptions;

  if (typeof fetchOrOptions === "function") {
    fetchImpl = fetchOrOptions;
    clientOptions = maybeOptions ?? {};
  } else {
    clientOptions = fetchOrOptions ?? {};
    fetchImpl = clientOptions.fetchImpl ?? globalThis.fetch;
  }

  const stateStore = clientOptions.stateStore;
  const onAudit = clientOptions.onAudit;
  const clientRouteErrors = clientOptions.routeErrors === true;

  const request = async <T = unknown>(
    path: string,
    options: ChannexRequestOptions = {},
  ): Promise<ChannexHttpResponse<T>> => {
    const url = buildChannexUrl(config.baseUrl, path);
    const startedAt = performance.now();
    const channexPropertyId = options.channexPropertyId;
    const ariBucket = options.ariBucket;
    const shouldRouteErrors =
      stateStore !== undefined ||
      clientRouteErrors ||
      options.routeErrors === true;

    let auditEmitted = false;
    const emitAudit = (
      status: number | null,
      errorCode: string | null,
    ): void => {
      if (auditEmitted || onAudit === undefined) {
        return;
      }
      auditEmitted = true;
      const meta: ChannexAuditMetadata = {
        status,
        url,
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        channex_property_id: channexPropertyId ?? null,
        error_code: errorCode,
      };
      onAudit(meta);
    };

    let responseStatus: number | null = null;

    try {
      if (stateStore !== undefined) {
        if (await stateStore.isAuthHalted()) {
          throw new ChannexAuthHaltedError();
        }

        const globalCooldownMs = await stateStore.getCooldownMs({
          kind: "global",
        });
        if (globalCooldownMs > 0) {
          throw new ChannexRateLimitError({
            retryAfterSeconds: Math.max(1, Math.ceil(globalCooldownMs / 1000)),
          });
        }

        if (
          ariBucket !== undefined &&
          channexPropertyId !== undefined &&
          channexPropertyId.length > 0
        ) {
          const propertyCooldownMs = await stateStore.getCooldownMs({
            kind: "property",
            bucket: ariBucket,
            channexPropertyId,
          });
          if (propertyCooldownMs > 0) {
            throw new ChannexRateLimitError({
              bucket: ariBucket,
              propertyId: channexPropertyId,
              retryAfterSeconds: Math.max(
                1,
                Math.ceil(propertyCooldownMs / 1000),
              ),
            });
          }

          const slot = await stateStore.consumeAriSlot(
            ariBucket,
            channexPropertyId,
          );
          if (!slot.allowed) {
            throw new ChannexRateLimitError({
              bucket: ariBucket,
              propertyId: channexPropertyId,
              retryAfterSeconds: slot.retryAfterSeconds,
            });
          }
        }
      }

      const headers: Record<string, string> = {
        ...options.headers,
        "Content-Type": "application/json",
        "user-api-key": config.apiKey,
      };

      const effectiveTimeoutMs =
        options.timeoutMs ??
        (ariBucket !== undefined
          ? config.ariTimeoutMs
          : config.standardTimeoutMs);
      const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
      const combinedSignal =
        options.signal !== undefined
          ? AbortSignal.any([options.signal, timeoutSignal])
          : timeoutSignal;

      const init: RequestInit = {
        method: options.method ?? "GET",
        headers,
        signal: combinedSignal,
      };

      if (options.body !== undefined) {
        init.body = JSON.stringify(options.body);
      }

      let response: Response;
      let data: T;
      try {
        response = await fetchImpl(url, init);
        data = (await parseResponseBody(response)) as T;
        responseStatus = response.status;
      } catch (err) {
        throw toTransientFetchError(err, effectiveTimeoutMs);
      }

      const httpResponse: ChannexHttpResponse<T> = {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        data,
      };

      if (shouldRouteErrors) {
        const handled = await handleChannexResponse(httpResponse, {
          ...(stateStore !== undefined ? { stateStore } : {}),
          ...(ariBucket !== undefined ? { ariBucket } : {}),
          ...(channexPropertyId !== undefined ? { channexPropertyId } : {}),
        });
        emitAudit(handled.status, null);
        return handled;
      }

      emitAudit(
        httpResponse.status,
        httpResponse.ok ? null : `HTTP_${httpResponse.status}`,
      );
      return httpResponse;
    } catch (err) {
      const errorCode =
        err instanceof AppError
          ? err.code
          : err instanceof Error
            ? err.name
            : "UNKNOWN_ERROR";
      emitAudit(responseStatus, errorCode);
      throw err;
    }
  };

  return {
    config,
    request,
    get: <T = unknown>(
      path: string,
      options?: Omit<ChannexRequestOptions, "method" | "body">,
    ) => request<T>(path, { ...options, method: "GET" }),
    post: <T = unknown>(
      path: string,
      body?: unknown,
      options?: Omit<ChannexRequestOptions, "method" | "body">,
    ) => request<T>(path, { ...options, method: "POST", body }),
    put: <T = unknown>(
      path: string,
      body?: unknown,
      options?: Omit<ChannexRequestOptions, "method" | "body">,
    ) => request<T>(path, { ...options, method: "PUT", body }),
    delete: <T = unknown>(
      path: string,
      options?: Omit<ChannexRequestOptions, "method" | "body">,
    ) => request<T>(path, { ...options, method: "DELETE" }),
  };
}

/**
 * Fetches 1-indexed Channex JSON:API pages using literal
 * `pagination[page]=1&pagination[limit]=100`, preserving any existing query
 * parameters on `path` and enforcing a hard brake at `CHANNEX_MAX_PAGES` (50).
 */
export async function fetchAllChannexPages<TItem = unknown>(
  client: ChannexHttpClient,
  path: string,
  options: FetchAllChannexPagesOptions = {},
): Promise<FetchAllChannexPagesResult<TItem>> {
  const { limit: rawLimit, maxPages: rawMaxPages, ...requestOptions } = options;

  const limit =
    rawLimit !== undefined && Number.isFinite(rawLimit)
      ? Math.min(CHANNEX_PAGE_LIMIT, Math.max(1, Math.trunc(rawLimit)))
      : CHANNEX_PAGE_LIMIT;

  const maxPages =
    rawMaxPages !== undefined && Number.isFinite(rawMaxPages)
      ? Math.min(CHANNEX_MAX_PAGES, Math.max(1, Math.trunc(rawMaxPages)))
      : CHANNEX_MAX_PAGES;

  const items: TItem[] = [];
  let pagesFetched = 0;
  let total: number | null = null;
  let truncated = false;

  for (let page = 1; page <= maxPages; page += 1) {
    const pagePath = appendPaginationQuery(path, page, limit);
    const response = await client.get<ChannexPaginatedEnvelope<TItem>>(
      pagePath,
      {
        ...requestOptions,
        routeErrors: requestOptions.routeErrors ?? true,
      },
    );

    pagesFetched += 1;

    const pageItems = Array.isArray(response.data?.data)
      ? response.data.data
      : [];
    const metaTotal = response.data?.meta?.total;
    if (typeof metaTotal === "number" && Number.isFinite(metaTotal)) {
      total = metaTotal;
    }

    items.push(...pageItems);

    if (pageItems.length === 0 || pageItems.length < limit) {
      break;
    }

    if (total !== null && items.length >= total) {
      break;
    }

    if (page === maxPages) {
      truncated = true;
    }
  }

  return {
    items,
    pagesFetched,
    total,
    truncated,
  };
}
