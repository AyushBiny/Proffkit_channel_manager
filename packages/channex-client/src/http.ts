import type { ChannexConfig } from "./config.js";

export type FetchLike = typeof fetch;

export type ChannexHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ChannexRequestOptions {
  method?: ChannexHttpMethod;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface ChannexHttpResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  data: T;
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

function buildChannexUrl(baseUrl: string, path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${baseUrl}${normalizedPath}`;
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

/**
 * Minimal native `fetch` wrapper injecting `user-api-key` and `Content-Type: application/json`,
 * ready for Phase 1/02 provisioning and Phase 1/03 rate-limiting/error routing.
 */
export function createChannexHttpClient(
  config: ChannexConfig,
  fetchImpl: FetchLike = globalThis.fetch,
): ChannexHttpClient {
  const request = async <T = unknown>(
    path: string,
    options: ChannexRequestOptions = {},
  ): Promise<ChannexHttpResponse<T>> => {
    const url = buildChannexUrl(config.baseUrl, path);
    const headers: Record<string, string> = {
      ...options.headers,
      "Content-Type": "application/json",
      "user-api-key": config.apiKey,
    };

    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
    };

    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body);
    }

    if (options.signal !== undefined) {
      init.signal = options.signal;
    }

    const response = await fetchImpl(url, init);
    const data = (await parseResponseBody(response)) as T;

    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      data,
    };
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
