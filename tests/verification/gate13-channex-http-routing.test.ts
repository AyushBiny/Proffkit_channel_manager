import { describe, expect, it } from "vitest";
import {
  CHANNEX_ARI_MAX_REQ_PER_MIN,
  CHANNEX_ARI_WINDOW_SECONDS,
  CHANNEX_MAX_PAGES,
  type ChannexAriBucket,
  type ChannexAriSlotResult,
  type ChannexAuditMetadata,
  ChannexAuthHaltedError,
  type ChannexCooldownScope,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  type ChannexStateStore,
  ChannexTransientError,
  createChannexConfig,
  createChannexHttpClient,
  fetchAllChannexPages,
} from "../../packages/channex-client/dist/index.js";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const SECRET_API_KEY = "sk_super_secret_channex_api_key_999";

function makeConfig() {
  return createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io/api/v1",
    apiKey: SECRET_API_KEY,
    defaultGroupId: VALID_UUID,
  });
}

class DeterministicStateStore implements ChannexStateStore {
  private authHalted = false;
  private readonly cooldowns = new Map<string, number>();
  private readonly counters = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  private nowMs = 1_700_000_000_000;

  advanceMs(deltaMs: number): void {
    this.nowMs += deltaMs;
  }

  private scopeKey(scope: ChannexCooldownScope): string {
    if (scope.kind === "global") {
      return "global";
    }
    return `prop:${scope.bucket}:${scope.channexPropertyId}`;
  }

  async isAuthHalted(): Promise<boolean> {
    return this.authHalted;
  }

  async tripAuthHalted(): Promise<void> {
    this.authHalted = true;
  }

  async getCooldownMs(scope: ChannexCooldownScope): Promise<number> {
    const key = this.scopeKey(scope);
    const expiresAt = this.cooldowns.get(key);
    if (expiresAt === undefined) {
      return 0;
    }
    const remaining = expiresAt - this.nowMs;
    if (remaining <= 0) {
      this.cooldowns.delete(key);
      return 0;
    }
    return remaining;
  }

  async setCooldown(scope: ChannexCooldownScope, ttlMs: number): Promise<void> {
    const key = this.scopeKey(scope);
    this.cooldowns.set(key, this.nowMs + Math.max(0, Math.ceil(ttlMs)));
  }

  async consumeAriSlot(
    bucket: ChannexAriBucket,
    channexPropertyId: string,
  ): Promise<ChannexAriSlotResult> {
    const key = `rate:${bucket}:${channexPropertyId}`;
    const existing = this.counters.get(key);
    if (existing !== undefined && existing.expiresAtMs <= this.nowMs) {
      this.counters.delete(key);
    }

    const active = this.counters.get(key);
    if (active === undefined) {
      const ttlMs = CHANNEX_ARI_WINDOW_SECONDS * 1000;
      this.counters.set(key, { count: 1, expiresAtMs: this.nowMs + ttlMs });
      return { allowed: true, count: 1, ttlMs, retryAfterSeconds: 0 };
    }

    const ttlMs = Math.max(1, active.expiresAtMs - this.nowMs);
    if (active.count >= CHANNEX_ARI_MAX_REQ_PER_MIN) {
      return {
        allowed: false,
        count: active.count,
        ttlMs,
        retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
      };
    }

    active.count += 1;
    return {
      allowed: true,
      count: active.count,
      ttlMs,
      retryAfterSeconds: 0,
    };
  }
}

describe("Gate 13: Channex HTTP Status Router, Pagination Brake & Redacted Audit", () => {
  it("scopes 429 with details.id to ONLY that property's avail bucket for (retry_after + 1) * 1000ms while restr succeeds and avail aborts pre-flight", async () => {
    const store = new DeterministicStateStore();
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      const url = String(input);
      if (url.endsWith("/api/v1/availability")) {
        return new Response(
          JSON.stringify({
            errors: {
              title: "Rate limit exceeded",
              details: { id: "prop_A", retry_after: 30 },
            },
          }),
          {
            status: 429,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ data: { ok: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    // 1. 429 on avail for prop_A -> throws ChannexRateLimitError and sets ONLY avail cooldown (31_000ms)
    let caught: unknown;
    try {
      await client.post(
        "/api/v1/availability",
        { values: [{ property_id: "prop_A" }] },
        { ariBucket: "avail", channexPropertyId: "prop_A" },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ChannexRateLimitError);
    if (caught instanceof ChannexRateLimitError) {
      expect(caught.bucket).toBe("avail");
      expect(caught.propertyId).toBe("prop_A");
      expect(caught.retryAfterSeconds).toBe(30);
    }
    expect(fetchCalls).toBe(1);

    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "avail",
        channexPropertyId: "prop_A",
      }),
    ).toBe(31_000);
    expect(
      await store.getCooldownMs({
        kind: "property",
        bucket: "restr",
        channexPropertyId: "prop_A",
      }),
    ).toBe(0);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(0);

    // 2. Subsequent restr call for prop_A SUCCEEDS (isolated bucket!)
    const restrRes = await client.post(
      "/api/v1/restrictions",
      { values: [{ property_id: "prop_A" }] },
      { ariBucket: "restr", channexPropertyId: "prop_A" },
    );
    expect(restrRes.status).toBe(200);
    expect(fetchCalls).toBe(2);

    // 3. Subsequent avail call for prop_A ABORTS pre-flight with 0 additional fetches!
    await expect(
      client.post(
        "/api/v1/availability",
        { values: [{ property_id: "prop_A" }] },
        { ariBucket: "avail", channexPropertyId: "prop_A" },
      ),
    ).rejects.toBeInstanceOf(ChannexRateLimitError);
    expect(fetchCalls).toBe(2);
  });

  it("handles global 429 (no details.id, Retry-After: 20) by setting global cooldown for 21_000ms", async () => {
    const store = new DeterministicStateStore();
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({ errors: { title: "Too Many Requests" } }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "20",
          },
        },
      );
    };

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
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
      expect(caught.retryAfterSeconds).toBe(20);
    }
    expect(await store.getCooldownMs({ kind: "global" })).toBe(21_000);
    expect(fetchCalls).toBe(1);

    // Subsequent request aborts pre-flight with 0 fetches
    await expect(
      client.get("/api/v1/booking_revisions/feed"),
    ).rejects.toBeInstanceOf(ChannexRateLimitError);
    expect(fetchCalls).toBe(1);
  });

  it("preemptively sets global cooldown for 13_000ms on 200 OK with dynamic RateLimit r=1;t=12", async () => {
    const store = new DeterministicStateStore();
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          RateLimit:
            '"property-burst-10s";r=1;t=12, "api-key-minute";r=550;t=40',
        },
      });
    };

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    const res = await client.get("/api/v1/properties");
    expect(res.status).toBe(200);
    expect(fetchCalls).toBe(1);
    expect(await store.getCooldownMs({ kind: "global" })).toBe(13_000);

    // Pre-flight aborts before cooldown expires (0 fetches)
    await expect(client.get("/api/v1/properties")).rejects.toBeInstanceOf(
      ChannexRateLimitError,
    );
    expect(fetchCalls).toBe(1);

    // Once cooldown expires, calls resume cleanly
    store.advanceMs(13_000);
    const resAfter = await client.get("/api/v1/properties");
    expect(resAfter.status).toBe(200);
    expect(fetchCalls).toBe(2);
  });

  it("routes 401 -> ChannexAuthHaltedError + trips auth_halted so subsequent calls abort pre-flight with 0 fetches", async () => {
    const store = new DeterministicStateStore();
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({ errors: { title: "Invalid user-api-key" } }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      );
    };

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    await expect(client.get("/api/v1/properties")).rejects.toBeInstanceOf(
      ChannexAuthHaltedError,
    );
    expect(fetchCalls).toBe(1);
    expect(await store.isAuthHalted()).toBe(true);

    // Subsequent call aborts pre-flight with 0 fetches
    await expect(client.get("/api/v1/properties")).rejects.toBeInstanceOf(
      ChannexAuthHaltedError,
    );
    expect(fetchCalls).toBe(1);
  });

  it("routes 404 -> ChannexReprovisionRequiredError (0 retries) and 400/403/422 -> ChannexNonRetryableError preserving errors.details", async () => {
    const store = new DeterministicStateStore();
    const fieldDetails = {
      rate: ["must be greater than or equal to 0"],
      date_from: ["must be YYYY-MM-DD"],
    };

    // 404 -> ChannexReprovisionRequiredError
    let calls404 = 0;
    const client404 = createChannexHttpClient(
      makeConfig(),
      async () => {
        calls404 += 1;
        return new Response(
          JSON.stringify({ errors: { title: "Property not found" } }),
          {
            status: 404,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
      { stateStore: store },
    );

    let err404: unknown;
    try {
      await client404.get("/api/v1/properties/prop_missing", {
        channexPropertyId: "prop_missing",
      });
    } catch (err) {
      err404 = err;
    }
    expect(err404).toBeInstanceOf(ChannexReprovisionRequiredError);
    if (err404 instanceof ChannexReprovisionRequiredError) {
      expect(err404.channexPropertyId).toBe("prop_missing");
    }
    expect(calls404).toBe(1);

    // 422 -> ChannexNonRetryableError preserving errors.details
    let calls422 = 0;
    const client422 = createChannexHttpClient(
      makeConfig(),
      async () => {
        calls422 += 1;
        return new Response(
          JSON.stringify({
            errors: {
              title: "Validation Failed",
              details: fieldDetails,
            },
          }),
          {
            status: 422,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
      { stateStore: store },
    );

    let err422: unknown;
    try {
      await client422.post("/api/v1/restrictions", { values: [] });
    } catch (err) {
      err422 = err;
    }
    expect(err422).toBeInstanceOf(ChannexNonRetryableError);
    if (err422 instanceof ChannexNonRetryableError) {
      expect(err422.statusCode).toBe(422);
      expect(err422.details).toEqual(fieldDetails);
    }
    expect(calls422).toBe(1);

    // 400 and 403 -> ChannexNonRetryableError (0 retries)
    for (const status of [400, 403] as const) {
      let calls = 0;
      const client = createChannexHttpClient(
        makeConfig(),
        async () => {
          calls += 1;
          return new Response(
            JSON.stringify({ errors: { title: `HTTP ${status}` } }),
            {
              status,
              headers: { "Content-Type": "application/json" },
            },
          );
        },
        { stateStore: store },
      );

      let caught: unknown;
      try {
        await client.get("/api/v1/properties");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ChannexNonRetryableError);
      if (caught instanceof ChannexNonRetryableError) {
        expect(caught.statusCode).toBe(status);
      }
      expect(calls).toBe(1);
    }
  });

  it("routes 503, network TypeError, and Timeout/Abort errors to ChannexTransientError", async () => {
    const store = new DeterministicStateStore();

    // 503 Service Unavailable
    const client503 = createChannexHttpClient(
      makeConfig(),
      async () =>
        new Response(JSON.stringify({ errors: { title: "Unavailable" } }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }),
      { stateStore: store },
    );
    await expect(client503.get("/api/v1/properties")).rejects.toBeInstanceOf(
      ChannexTransientError,
    );

    // Network failure
    const clientNetErr = createChannexHttpClient(
      makeConfig(),
      async () => {
        throw new TypeError("fetch failed: ECONNRESET");
      },
      { stateStore: store },
    );
    await expect(clientNetErr.get("/api/v1/properties")).rejects.toBeInstanceOf(
      ChannexTransientError,
    );

    // Timeout / AbortError
    const clientTimeout = createChannexHttpClient(
      makeConfig(),
      async () => {
        const timeoutErr = new Error(
          "The operation was aborted due to timeout",
        );
        timeoutErr.name = "TimeoutError";
        throw timeoutErr;
      },
      { stateStore: store },
    );

    let timeoutCaught: unknown;
    try {
      await clientTimeout.get("/api/v1/properties");
    } catch (err) {
      timeoutCaught = err;
    }
    expect(timeoutCaught).toBeInstanceOf(ChannexTransientError);
    if (timeoutCaught instanceof ChannexTransientError) {
      expect(timeoutCaught.statusCode).toBe(408);
    }
  });

  it("fetchAllChannexPages() sends literal pagination[page]=1&pagination[limit]=100 and hard-stops at CHANNEX_MAX_PAGES = 50", async () => {
    expect(CHANNEX_MAX_PAGES).toBe(50);

    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      const pageMatch = url.match(/pagination\[page\]=(\d+)/);
      const pageNum = pageMatch?.[1] ? Number(pageMatch[1]) : 0;

      return new Response(
        JSON.stringify({
          data: Array.from({ length: 100 }, (_, idx) => ({
            id: `item-${pageNum}-${idx}`,
          })),
          meta: {
            page: pageNum,
            limit: 100,
            total: 9_999,
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    };

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      routeErrors: true,
    });

    // Even if a caller passes maxPages > 50, the hard brake MUST cap at 50!
    const result = await fetchAllChannexPages<{ id: string }>(
      client,
      "/api/v1/properties",
      { maxPages: 75 },
    );

    expect(requestedUrls).toHaveLength(50);
    expect(requestedUrls[0]).toBe(
      "https://staging.channex.io/api/v1/properties?pagination[page]=1&pagination[limit]=100",
    );
    expect(requestedUrls[49]).toBe(
      "https://staging.channex.io/api/v1/properties?pagination[page]=50&pagination[limit]=100",
    );
    for (const url of requestedUrls) {
      expect(url).not.toContain("pagination[page]=0");
      expect(url).not.toContain("pagination[page]=51");
    }

    expect(result.pagesFetched).toBe(50);
    expect(result.items).toHaveLength(5_000);
    expect(result.total).toBe(9_999);
    expect(result.truncated).toBe(true);
  });

  it("onAudit emits ONLY the exact 5 metadata keys with ZERO user-api-key and ZERO guest PII leakage", async () => {
    const store = new DeterministicStateStore();
    const audits: ChannexAuditMetadata[] = [];
    const rawGuestPhone = "+919876543210";
    const rawGuestEmail = "secret.guest@example.com";

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "rev-1",
              attributes: {
                customer: {
                  name: "Aarav",
                  phone: rawGuestPhone,
                  email: rawGuestEmail,
                },
              },
            },
          ],
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-echo-key": SECRET_API_KEY,
          },
        },
      );

    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
      onAudit: (meta) => audits.push(meta),
    });

    await client.get("/api/v1/booking_revisions/feed", {
      channexPropertyId: "prop_audit_1",
    });

    expect(audits).toHaveLength(1);
    const meta = audits[0];
    expect(meta).toBeDefined();
    expect(Object.keys(meta ?? {}).sort()).toEqual([
      "channex_property_id",
      "duration_ms",
      "error_code",
      "status",
      "url",
    ]);
    expect(meta?.status).toBe(200);
    expect(meta?.url).toBe(
      "https://staging.channex.io/api/v1/booking_revisions/feed",
    );
    expect(meta?.channex_property_id).toBe("prop_audit_1");
    expect(meta?.error_code).toBeNull();
    expect(typeof meta?.duration_ms).toBe("number");

    const serialized = JSON.stringify(audits);
    expect(serialized).not.toContain(SECRET_API_KEY);
    expect(serialized).not.toContain("user-api-key");
    expect(serialized).not.toContain(rawGuestPhone);
    expect(serialized).not.toContain(rawGuestEmail);
  });

  it("maintains Phase I/02 backward compatibility: createChannexHttpClient(config, mockFetch) with NO stateStore returns non-2xx cleanly", async () => {
    for (const status of [401, 404, 422, 429, 503] as const) {
      const client = createChannexHttpClient(makeConfig(), async () => {
        return new Response(
          JSON.stringify({ errors: { title: `Status ${status}` } }),
          {
            status,
            headers: { "Content-Type": "application/json" },
          },
        );
      });

      const res = await client.get<{ errors: { title: string } }>(
        "/api/v1/properties",
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBe(status);
      expect(res.data.errors.title).toBe(`Status ${status}`);
    }
  });
});
