import { describe, expect, it, vi } from "vitest";
import {
  CHANNEX_MAX_PAGES,
  CHANNEX_PAGE_LIMIT,
  type ChannexAuditMetadata,
  ChannexAuthHaltedError,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  ChannexSafeTitleSchema,
  ChannexTransientError,
  createChannexConfig,
  createChannexHttpClient,
  type FetchLike,
  fetchAllChannexPages,
  handleChannexResponse,
  sanitizeChannexTitle,
} from "../src/index.js";
import { InMemoryChannexStateStore } from "./helpers/in-memory-store.js";

const VALID_GROUP_ID = "11111111-2222-4333-8444-555555555555";
const SECRET_API_KEY = "super_secret_test_key_never_log";

function makeConfig(
  overrides: { ariTimeoutMs?: number; standardTimeoutMs?: number } = {},
) {
  return createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: SECRET_API_KEY,
    defaultGroupId: VALID_GROUP_ID,
    ...overrides,
  });
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

describe("Channex HTTP Gateway — Rate Limits, Cooldown Isolation & Auth Circuit Breaker", () => {
  it("429 scoped to avail with details.id isolates restr & global and blocks subsequent avail pre-flight with 0 fetches", async () => {
    let nowMs = 1_700_000_000_000;
    const store = new InMemoryChannexStateStore(() => nowMs);

    const mockFetch = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/availability")) {
        return jsonResponse(
          {
            errors: {
              code: "too_many_requests",
              title: "Too Many Requests",
              details: { id: "prop-A", retry_after: 12 },
            },
          },
          429,
        );
      }
      return jsonResponse({ data: { ok: true } }, 200);
    });

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    // 1. avail for prop-A hits 429 with details.id = "prop-A", retry_after = 12
    let caught: unknown;
    try {
      await client.post(
        "/api/v1/availability",
        { values: [] },
        { ariBucket: "avail", channexPropertyId: "prop-A" },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ChannexRateLimitError);
    if (caught instanceof ChannexRateLimitError) {
      expect(caught.statusCode).toBe(429);
      expect(caught.code).toBe("CHANNEX_RATE_LIMITED");
      expect(caught.bucket).toBe("avail");
      expect(caught.propertyId).toBe("prop-A");
      expect(caught.retryAfterSeconds).toBe(12);
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Cooldown must be set ONLY for { property, avail, prop-A } = (12 + 1) * 1000 = 13_000ms
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "avail",
        channexPropertyId: "prop-A",
      }),
    ).toBe(13_000);
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "restr",
        channexPropertyId: "prop-A",
      }),
    ).toBe(0);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(0);

    // 2. Subsequent avail call for prop-A aborts pre-flight (0 additional fetches)
    await expect(
      client.post(
        "/api/v1/availability",
        { values: [] },
        { ariBucket: "avail", channexPropertyId: "prop-A" },
      ),
    ).rejects.toThrow(ChannexRateLimitError);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // 3. restr call for prop-A is completely unaffected and succeeds
    const restrRes = await client.post(
      "/api/v1/restrictions",
      { values: [] },
      { ariBucket: "restr", channexPropertyId: "prop-A" },
    );
    expect(restrRes.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // 4. avail call for another property (prop-B) is also unaffected
    mockFetch.mockResolvedValueOnce(jsonResponse({ data: { ok: true } }, 200));
    const propBRes = await client.post(
      "/api/v1/availability",
      { values: [] },
      { ariBucket: "avail", channexPropertyId: "prop-B" },
    );
    expect(propBRes.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // 5. After cooldown expires, prop-A avail can issue fetch again
    nowMs += 13_001;
    mockFetch.mockResolvedValueOnce(jsonResponse({ data: { ok: true } }, 200));
    const recoveredRes = await client.post(
      "/api/v1/availability",
      { values: [] },
      { ariBucket: "avail", channexPropertyId: "prop-A" },
    );
    expect(recoveredRes.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it("supports flat { details: { id, retry_after } } 429 payloads as well as nested errors.details", async () => {
    const nowMs = 1_700_000_000_000;
    const store = new InMemoryChannexStateStore(() => nowMs);

    const response = {
      status: 429,
      ok: false,
      headers: new Headers(),
      data: { details: { id: "prop-flat", retry_after: 9 } },
    };

    await expect(
      handleChannexResponse(response, {
        stateStore: store,
        ariBucket: "restr",
        channexPropertyId: "prop-flat",
      }),
    ).rejects.toThrow(ChannexRateLimitError);

    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "restr",
        channexPropertyId: "prop-flat",
      }),
    ).toBe(10_000);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(0);
  });

  it("global 429 without details.id sets global cooldown (retryAfter + 1) * 1000 and blocks subsequent requests pre-flight", async () => {
    let nowMs = 1_700_000_000_000;
    const store = new InMemoryChannexStateStore(() => nowMs);

    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ errors: { title: "Rate limit exceeded" } }, 429, {
        "Retry-After": "19",
      }),
    );

    const client = createChannexHttpClient(makeConfig(), {
      fetchImpl: mockFetch,
      stateStore: store,
    });

    let caught: unknown;
    try {
      await client.get("/api/v1/booking_revisions/feed");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ChannexRateLimitError);
    if (caught instanceof ChannexRateLimitError) {
      expect(caught.bucket).toBeUndefined();
      expect(caught.retryAfterSeconds).toBe(19);
    }
    expect(await store.getCooldownMs({ kind: "global" })).toBe(20_000);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Next call must abort pre-flight with 0 fetches
    await expect(
      client.get("/api/v1/properties", {
        ariBucket: "avail",
        channexPropertyId: "prop-1",
      }),
    ).rejects.toThrow(ChannexRateLimitError);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Fallback to 1s -> 2000ms when neither details.retry_after nor Retry-After is present
    nowMs += 21_000;
    mockFetch.mockResolvedValueOnce(jsonResponse({}, 429));
    await expect(client.get("/api/v1/properties")).rejects.toThrow(
      ChannexRateLimitError,
    );
    expect(await store.getCooldownMs({ kind: "global" })).toBe(2_000);
  });

  it("200 OK with unknown RateLimit header entry r<=1 dynamically sets global cooldown (t + 1) * 1000", async () => {
    const nowMs = 1_700_000_000_000;
    const store = new InMemoryChannexStateStore(() => nowMs);

    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: [] }, 200, {
        RateLimit:
          '"future-edge-burst-policy";r=1;t=14, "api-key-minute";r=580;t=45',
      }),
    );

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    const res = await client.get("/api/v1/properties");
    expect(res.status).toBe(200);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(15_000);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Subsequent call must abort pre-flight with 0 additional fetches
    await expect(client.get("/api/v1/properties")).rejects.toThrow(
      ChannexRateLimitError,
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("401 trips auth_halted and subsequent calls abort pre-flight with ChannexAuthHaltedError (0 fetches)", async () => {
    const store = new InMemoryChannexStateStore();
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ errors: { title: "Unauthorized" } }, 401),
    );

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    await expect(client.get("/api/v1/properties")).rejects.toThrow(
      ChannexAuthHaltedError,
    );
    expect(await store.isAuthHalted()).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Subsequent call must fail pre-flight without touching fetch
    await expect(
      client.post(
        "/api/v1/availability",
        { values: [] },
        { ariBucket: "avail", channexPropertyId: "prop-1" },
      ),
    ).rejects.toThrow(ChannexAuthHaltedError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("enforces local 8 req/60s ARI bucket pre-flight without touching the other bucket", async () => {
    const nowMs = 1_700_000_000_000;
    const store = new InMemoryChannexStateStore(() => nowMs);
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: { ok: true } }, 200),
    );

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    for (let i = 0; i < 8; i += 1) {
      await client.post(
        "/api/v1/availability",
        { values: [] },
        { ariBucket: "avail", channexPropertyId: "prop-1" },
      );
    }
    expect(mockFetch).toHaveBeenCalledTimes(8);

    // 9th avail call for prop-1 is blocked pre-flight (0 fetches)
    await expect(
      client.post(
        "/api/v1/availability",
        { values: [] },
        { ariBucket: "avail", channexPropertyId: "prop-1" },
      ),
    ).rejects.toThrow(ChannexRateLimitError);
    expect(mockFetch).toHaveBeenCalledTimes(8);

    // restr bucket for the same property still works
    const restrRes = await client.post(
      "/api/v1/restrictions",
      { values: [] },
      { ariBucket: "restr", channexPropertyId: "prop-1" },
    );
    expect(restrRes.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(9);
  });
});

describe("Channex HTTP Gateway — Typed Error Routing & Timeouts", () => {
  it("routes 404 to ChannexReprovisionRequiredError preserving channexPropertyId", async () => {
    const store = new InMemoryChannexStateStore();
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ errors: { title: "Property not found" } }, 404),
    );
    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    let caught: unknown;
    try {
      await client.get("/api/v1/properties/prop-gone", {
        channexPropertyId: "prop-gone",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ChannexReprovisionRequiredError);
    if (caught instanceof ChannexReprovisionRequiredError) {
      expect(caught.statusCode).toBe(404);
      expect(caught.code).toBe("CHANNEX_REPROVISION_REQUIRED");
      expect(caught.channexPropertyId).toBe("prop-gone");
    }
  });

  it("routes 422 (and 400/403) to ChannexNonRetryableError preserving errors.details", async () => {
    const store = new InMemoryChannexStateStore();
    const validationDetails = {
      title: ["can't be blank"],
      rate: ["must be greater than 0"],
    };
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse(
        {
          errors: {
            code: "validation_error",
            title: "Validation Error",
            details: validationDetails,
          },
        },
        422,
      ),
    );

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    let caught: unknown;
    try {
      await client.post("/api/v1/rate_plans", { rate_plan: {} });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ChannexNonRetryableError);
    if (caught instanceof ChannexNonRetryableError) {
      expect(caught.statusCode).toBe(422);
      expect(caught.code).toBe("CHANNEX_NON_RETRYABLE");
      expect(caught.message).toBe("Validation Error");
      expect(caught.details).toEqual(validationDetails);
    }

    // 400 and 403 also map to ChannexNonRetryableError
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        { errors: { title: "Bad Request", details: { x: 1 } } },
        400,
      ),
    );
    await expect(client.get("/api/v1/properties")).rejects.toThrow(
      ChannexNonRetryableError,
    );

    mockFetch.mockResolvedValueOnce(
      jsonResponse({ errors: { title: "Forbidden" } }, 403),
    );
    await expect(client.get("/api/v1/properties")).rejects.toThrow(
      ChannexNonRetryableError,
    );
  });

  it("routes 503, fetch abort/timeout, and network failures to ChannexTransientError", async () => {
    const store = new InMemoryChannexStateStore();

    // 503 response
    const mock503 = vi.fn<FetchLike>(async () =>
      jsonResponse({ errors: { title: "Service Unavailable" } }, 503),
    );
    const client503 = createChannexHttpClient(makeConfig(), mock503, {
      stateStore: store,
    });

    let err503: unknown;
    try {
      await client503.get("/api/v1/properties");
    } catch (err) {
      err503 = err;
    }
    expect(err503).toBeInstanceOf(ChannexTransientError);
    if (err503 instanceof ChannexTransientError) {
      expect(err503.statusCode).toBe(503);
      expect(err503.code).toBe("CHANNEX_TRANSIENT");
    }

    // Real AbortSignal.timeout trigger
    const mockSlow = vi.fn<FetchLike>(
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          expect(signal).toBeDefined();
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );

    const clientTimeout = createChannexHttpClient(
      makeConfig({ ariTimeoutMs: 25, standardTimeoutMs: 25 }),
      mockSlow,
      { stateStore: store },
    );

    let timeoutErr: unknown;
    try {
      await clientTimeout.get("/api/v1/availability", {
        ariBucket: "avail",
        channexPropertyId: "prop-timeout",
      });
    } catch (err) {
      timeoutErr = err;
    }
    expect(timeoutErr).toBeInstanceOf(ChannexTransientError);
    if (timeoutErr instanceof ChannexTransientError) {
      expect(timeoutErr.statusCode).toBe(408);
      expect(timeoutErr.cause).toBeDefined();
    }

    // Caller-supplied signal combined via AbortSignal.any
    const callerAbort = new AbortController();
    callerAbort.abort(new DOMException("Cancelled by caller", "AbortError"));
    let callerAbortErr: unknown;
    try {
      await clientTimeout.get("/api/v1/properties", {
        signal: callerAbort.signal,
      });
    } catch (err) {
      callerAbortErr = err;
    }
    expect(callerAbortErr).toBeInstanceOf(ChannexTransientError);
    if (callerAbortErr instanceof ChannexTransientError) {
      expect(callerAbortErr.statusCode).toBe(408);
    }

    // Generic network failure
    const mockNetworkFail = vi.fn<FetchLike>(async () => {
      throw new TypeError("fetch failed");
    });
    const clientNet = createChannexHttpClient(makeConfig(), mockNetworkFail, {
      stateStore: store,
    });
    await expect(clientNet.get("/api/v1/properties")).rejects.toThrow(
      ChannexTransientError,
    );
  });

  it("preserves legacy I/02 behavior (returns non-2xx ChannexHttpResponse without throwing) when stateStore and routeErrors are omitted", async () => {
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ errors: { title: "Mapped to channel" } }, 422),
    );
    const legacyClient = createChannexHttpClient(makeConfig(), mockFetch);

    const res = await legacyClient.delete("/api/v1/properties/prop-1");
    expect(res.status).toBe(422);
    expect(res.ok).toBe(false);
    expect(res.data).toEqual({ errors: { title: "Mapped to channel" } });
  });
});

describe("Channex HTTP Gateway — 1-Indexed Pagination & 50-Page Hard Brake", () => {
  it("uses literal ?pagination[page]=1&pagination[limit]=100, preserves existing query params, and stops early when page is short or meta.total reached", async () => {
    const requestedUrls: string[] = [];
    const mockFetch = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("pagination[page]=1")) {
        const items = Array.from({ length: CHANNEX_PAGE_LIMIT }, (_, idx) => ({
          id: `item-${idx + 1}`,
        }));
        return jsonResponse({
          data: items,
          meta: { page: 1, limit: 100, total: 125 },
        });
      }
      const items = Array.from({ length: 25 }, (_, idx) => ({
        id: `item-${101 + idx}`,
      }));
      return jsonResponse({
        data: items,
        meta: { page: 2, limit: 100, total: 125 },
      });
    });

    const client = createChannexHttpClient(makeConfig(), mockFetch);
    const result = await fetchAllChannexPages<{ id: string }>(
      client,
      "/api/v1/booking_revisions/feed?filter[property_id]=prop-1",
    );

    expect(requestedUrls).toEqual([
      "https://staging.channex.io/api/v1/booking_revisions/feed?filter[property_id]=prop-1&pagination[page]=1&pagination[limit]=100",
      "https://staging.channex.io/api/v1/booking_revisions/feed?filter[property_id]=prop-1&pagination[page]=2&pagination[limit]=100",
    ]);
    expect(requestedUrls[0]).not.toContain("page=0");
    expect(requestedUrls[0]).not.toContain("%5B");
    expect(result.pagesFetched).toBe(2);
    expect(result.items).toHaveLength(125);
    expect(result.total).toBe(125);
    expect(result.truncated).toBe(false);
  });

  it("enforces hard brake at CHANNEX_MAX_PAGES (50) and NEVER requests page 51", async () => {
    const requestedUrls: string[] = [];
    const mockFetch = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      const items = Array.from({ length: CHANNEX_PAGE_LIMIT }, (_, idx) => ({
        id: `${requestedUrls.length}-${idx}`,
      }));
      return jsonResponse({ data: items });
    });

    const client = createChannexHttpClient(makeConfig(), mockFetch);
    const result = await fetchAllChannexPages<{ id: string }>(
      client,
      "/api/v1/booking_revisions/feed",
    );

    expect(result.pagesFetched).toBe(CHANNEX_MAX_PAGES);
    expect(result.items).toHaveLength(CHANNEX_MAX_PAGES * CHANNEX_PAGE_LIMIT);
    expect(result.truncated).toBe(true);
    expect(requestedUrls).toHaveLength(50);
    expect(requestedUrls[0]).toBe(
      "https://staging.channex.io/api/v1/booking_revisions/feed?pagination[page]=1&pagination[limit]=100",
    );
    expect(requestedUrls[49]).toBe(
      "https://staging.channex.io/api/v1/booking_revisions/feed?pagination[page]=50&pagination[limit]=100",
    );
    expect(
      requestedUrls.some((url) => url.includes("pagination[page]=51")),
    ).toBe(false);
  });
});

describe("Channex HTTP Gateway — PII-Free & Credential-Free Audit Metadata", () => {
  it("onAudit emits ONLY { status, url, duration_ms, channex_property_id, error_code } with zero user-api-key or guest PII", async () => {
    const store = new InMemoryChannexStateStore();
    const auditEvents: ChannexAuditMetadata[] = [];

    const mockFetch = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.includes("unauthorized")) {
        return jsonResponse(
          {
            errors: { title: "Unauthorized" },
            guest: { name: "Jane Doe", email: "jane.secret@example.com" },
          },
          401,
        );
      }
      return jsonResponse(
        {
          data: {
            id: "rev-1",
            attributes: {
              customer: {
                name: "Jane Doe",
                mail: "jane.secret@example.com",
                phone: "+91-9999988888",
              },
            },
          },
        },
        200,
      );
    });

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
      onAudit: (meta) => {
        auditEvents.push(meta);
      },
    });

    // Success path
    await client.post(
      "/api/v1/booking_revisions/rev-1/ack",
      { guest_name: "Jane Doe", card: "4111-1111" },
      { channexPropertyId: "chx-prop-42" },
    );

    // 401 error path
    await expect(
      client.get("/api/v1/unauthorized", { channexPropertyId: "chx-prop-42" }),
    ).rejects.toThrow(ChannexAuthHaltedError);

    // Pre-flight auth_halted error path (0 fetch, status: null)
    await expect(
      client.get("/api/v1/properties", { channexPropertyId: "chx-prop-42" }),
    ).rejects.toThrow(ChannexAuthHaltedError);

    expect(auditEvents).toHaveLength(3);

    const expectedKeys = [
      "channex_property_id",
      "duration_ms",
      "error_code",
      "status",
      "url",
    ];
    for (const event of auditEvents) {
      expect(Object.keys(event).sort()).toEqual(expectedKeys);
      expect(typeof event.duration_ms).toBe("number");
      expect(event.duration_ms).toBeGreaterThanOrEqual(0);
    }

    expect(auditEvents[0]).toMatchObject({
      status: 200,
      url: "https://staging.channex.io/api/v1/booking_revisions/rev-1/ack",
      channex_property_id: "chx-prop-42",
      error_code: null,
    });
    expect(auditEvents[1]).toMatchObject({
      status: 401,
      url: "https://staging.channex.io/api/v1/unauthorized",
      channex_property_id: "chx-prop-42",
      error_code: "CHANNEX_AUTH_HALTED",
    });
    expect(auditEvents[2]).toMatchObject({
      status: null,
      url: "https://staging.channex.io/api/v1/properties",
      channex_property_id: "chx-prop-42",
      error_code: "CHANNEX_AUTH_HALTED",
    });

    const serialized = JSON.stringify(auditEvents);
    expect(serialized).not.toContain(SECRET_API_KEY);
    expect(serialized).not.toContain("user-api-key");
    expect(serialized).not.toContain("Jane Doe");
    expect(serialized).not.toContain("jane.secret@example.com");
    expect(serialized).not.toContain("4111-1111");
  });
});

describe("ChannexSafeTitleSchema & sanitizeChannexTitle hardening", () => {
  it("strips <script> blocks, ALL remaining HTML tags, {{...}} templates, SQL -- markers, and semicolons", () => {
    expect(
      ChannexSafeTitleSchema.parse(
        "Hotel <script>alert(1)</script> {{7*7}}; DROP TABLE",
      ),
    ).toBe("Hotel DROP TABLE");

    expect(
      ChannexSafeTitleSchema.parse(
        "  <script>alert(1)</script>Deluxe {{7*7}} Suite -- drop; </script> ",
      ),
    ).toBe("Deluxe Suite drop");

    expect(
      ChannexSafeTitleSchema.parse("<b>Grand</b> <img src=x onerror=alert(1)>"),
    ).toBe("Grand");

    expect(
      sanitizeChannexTitle(
        "<div>Royal <span>Suite</span></div> {{user.name}} -- test; {{",
      ),
    ).toBe("Royal Suite test");
  });
});
