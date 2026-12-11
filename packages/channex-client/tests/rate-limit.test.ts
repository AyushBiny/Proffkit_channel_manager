import { AppError, ConflictError, ValidationError } from "@proffkit/core";
import { describe, expect, it } from "vitest";
import { createChannexConfig } from "../src/config.js";
import {
  CHANNEX_ARI_MAX_REQ_PER_MIN,
  CHANNEX_ARI_TIMEOUT_MS,
  CHANNEX_ARI_WINDOW_SECONDS,
  CHANNEX_MASKED_PII,
  CHANNEX_MAX_PAGES,
  CHANNEX_PAGE_LIMIT,
  CHANNEX_STANDARD_TIMEOUT_MS,
  preserveUnmaskedPii,
} from "../src/constants.js";
import {
  assertChannexDeleteOk,
  ChannexAuthHaltedError,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  ChannexTransientError,
  extractChannexResourceId,
} from "../src/errors.js";
import * as provisionErrors from "../src/provision/errors.js";
import {
  getRequiredCooldownSeconds,
  parseRateLimitHeader,
} from "../src/rate-limit.js";
import { InMemoryChannexStateStore } from "./helpers/in-memory-store.js";

const VALID_GROUP_ID = "11111111-2222-4333-8444-555555555555";

describe("constants & preserveUnmaskedPii", () => {
  it("exports canonical Channex constants", () => {
    expect(CHANNEX_MASKED_PII).toBe("***");
    expect(CHANNEX_PAGE_LIMIT).toBe(100);
    expect(CHANNEX_MAX_PAGES).toBe(50);
    expect(CHANNEX_ARI_TIMEOUT_MS).toBe(10_000);
    expect(CHANNEX_STANDARD_TIMEOUT_MS).toBe(15_000);
    expect(CHANNEX_ARI_MAX_REQ_PER_MIN).toBe(8);
    expect(CHANNEX_ARI_WINDOW_SECONDS).toBe(60);
  });

  it("preserves non-empty existing PII when incoming is '***' and updates otherwise", () => {
    const kept: string = preserveUnmaskedPii("guest@hotel.com", "***");
    expect(kept).toBe("guest@hotel.com");

    const updated: string = preserveUnmaskedPii(
      "old@hotel.com",
      "new@hotel.com",
    );
    expect(updated).toBe("new@hotel.com");

    // Empty/null/undefined existing cannot preserve unmasked PII
    expect(preserveUnmaskedPii("", "***")).toBe("***");
    expect(preserveUnmaskedPii(null, "***")).toBe("***");
    expect(preserveUnmaskedPii(undefined, "***")).toBe("***");

    // Nullable incoming preserved cleanly
    const nullableKeep: string | null = preserveUnmaskedPii("Jane Doe", "***");
    expect(nullableKeep).toBe("Jane Doe");
    const nullableClear: string | null = preserveUnmaskedPii("Jane Doe", null);
    expect(nullableClear).toBeNull();
    const undefinedClear: string | undefined = preserveUnmaskedPii(
      "Jane Doe",
      undefined,
    );
    expect(undefinedClear).toBeUndefined();
  });
});

describe("unified Channex error hierarchy & provision/errors.ts identity", () => {
  it("shares exact instanceof class and helper references with provision/errors.ts", () => {
    expect(provisionErrors.ChannexAuthHaltedError).toBe(ChannexAuthHaltedError);
    expect(provisionErrors.ChannexRateLimitError).toBe(ChannexRateLimitError);
    expect(provisionErrors.ChannexReprovisionRequiredError).toBe(
      ChannexReprovisionRequiredError,
    );
    expect(provisionErrors.ChannexNonRetryableError).toBe(
      ChannexNonRetryableError,
    );
    expect(provisionErrors.ChannexTransientError).toBe(ChannexTransientError);
    expect(provisionErrors.assertChannexDeleteOk).toBe(assertChannexDeleteOk);
    expect(provisionErrors.extractChannexResourceId).toBe(
      extractChannexResourceId,
    );
  });

  it("constructs all 5 canonical Channex error classes extending AppError and Error", () => {
    const authErr = new ChannexAuthHaltedError("Invalid key", { reason: 401 });
    expect(authErr).toBeInstanceOf(Error);
    expect(authErr).toBeInstanceOf(AppError);
    expect(authErr).toBeInstanceOf(provisionErrors.ChannexAuthHaltedError);
    expect(authErr.name).toBe("ChannexAuthHaltedError");
    expect(authErr.statusCode).toBe(401);
    expect(authErr.code).toBe("CHANNEX_AUTH_HALTED");
    expect(authErr.details).toEqual({ reason: 401 });

    const rateErr = new ChannexRateLimitError({
      bucket: "avail",
      propertyId: "prop-1",
      retryAfterSeconds: 13,
      details: { policy: "property-burst-10s" },
    });
    expect(rateErr).toBeInstanceOf(AppError);
    expect(rateErr).toBeInstanceOf(provisionErrors.ChannexRateLimitError);
    expect(rateErr.name).toBe("ChannexRateLimitError");
    expect(rateErr.statusCode).toBe(429);
    expect(rateErr.code).toBe("CHANNEX_RATE_LIMITED");
    expect(rateErr.bucket).toBe("avail");
    expect(rateErr.propertyId).toBe("prop-1");
    expect(rateErr.retryAfterSeconds).toBe(13);
    expect(rateErr.details).toEqual({ policy: "property-burst-10s" });

    const reprovErr = new ChannexReprovisionRequiredError({
      channexPropertyId: "prop-deleted",
      details: { status: 404 },
    });
    expect(reprovErr).toBeInstanceOf(AppError);
    expect(reprovErr).toBeInstanceOf(
      provisionErrors.ChannexReprovisionRequiredError,
    );
    expect(reprovErr.name).toBe("ChannexReprovisionRequiredError");
    expect(reprovErr.statusCode).toBe(404);
    expect(reprovErr.code).toBe("CHANNEX_REPROVISION_REQUIRED");
    expect(reprovErr.channexPropertyId).toBe("prop-deleted");
    expect(reprovErr.message).toContain("prop-deleted");

    const nonRetryErr = new ChannexNonRetryableError(422, "Invalid payload", {
      field: ["required"],
    });
    expect(nonRetryErr).toBeInstanceOf(AppError);
    expect(nonRetryErr.name).toBe("ChannexNonRetryableError");
    expect(nonRetryErr.statusCode).toBe(422);
    expect(nonRetryErr.code).toBe("CHANNEX_NON_RETRYABLE");
    expect(nonRetryErr.details).toEqual({ field: ["required"] });

    const cause = new Error("socket hang up");
    const transientErr = new ChannexTransientError({
      statusCode: 504,
      message: "Gateway timeout",
      cause,
      details: { timeout_ms: 10_000 },
    });
    expect(transientErr).toBeInstanceOf(AppError);
    expect(transientErr.name).toBe("ChannexTransientError");
    expect(transientErr.statusCode).toBe(504);
    expect(transientErr.code).toBe("CHANNEX_TRANSIENT");
    expect(transientErr.cause).toBe(cause);
    expect(transientErr.details).toEqual({ timeout_ms: 10_000 });
  });

  it("preserves existing I/02 provision error helper behavior", () => {
    expect(() =>
      assertChannexDeleteOk(
        {
          status: 422,
          ok: false,
          headers: new Headers(),
          data: { errors: { title: "Mapped to Booking.com" } },
        },
        "room type",
      ),
    ).toThrow(ConflictError);

    expect(
      extractChannexResourceId({ data: { id: "chx-res-1" } }, "property"),
    ).toBe("chx-res-1");
  });
});

describe("createChannexConfig boot guard, /api/v1 stripping, and timeouts", () => {
  it("strips trailing slashes and trailing /api/v1 while preserving hostname guard", () => {
    const cases = [
      "https://staging.channex.io",
      "https://staging.channex.io/",
      "https://staging.channex.io/api/v1",
      "https://staging.channex.io/api/v1/",
      "https://staging.channex.io/api/v1///",
    ];

    for (const baseUrl of cases) {
      const cfg = createChannexConfig({
        appEnv: "staging",
        baseUrl,
        apiKey: "test-key",
        defaultGroupId: VALID_GROUP_ID,
      });
      expect(cfg.baseUrl).toBe("https://staging.channex.io");
      expect(cfg.hostname).toBe("staging.channex.io");
      expect(cfg.ariTimeoutMs).toBe(10_000);
      expect(cfg.standardTimeoutMs).toBe(15_000);
    }

    const prodCfg = createChannexConfig({
      appEnv: "production",
      baseUrl: "https://app.channex.io/api/v1/",
      apiKey: "prod-key",
      defaultGroupId: VALID_GROUP_ID,
      ariTimeoutMs: 8_000,
      standardTimeoutMs: 12_000,
    });
    expect(prodCfg.baseUrl).toBe("https://app.channex.io");
    expect(prodCfg.hostname).toBe("app.channex.io");
    expect(prodCfg.ariTimeoutMs).toBe(8_000);
    expect(prodCfg.standardTimeoutMs).toBe(12_000);
  });

  it("rejects spoofed hostnames, http, embedded credentials, and non-positive integer timeouts", () => {
    expect(() =>
      createChannexConfig({
        appEnv: "production",
        baseUrl: "https://staging.channex.io/api/v1",
        apiKey: "k",
        defaultGroupId: VALID_GROUP_ID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "https://staging.channex.io.attacker.test",
        apiKey: "k",
        defaultGroupId: VALID_GROUP_ID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "http://staging.channex.io",
        apiKey: "k",
        defaultGroupId: VALID_GROUP_ID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "https://user:pass@staging.channex.io",
        apiKey: "k",
        defaultGroupId: VALID_GROUP_ID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "https://staging.channex.io",
        apiKey: "k",
        defaultGroupId: VALID_GROUP_ID,
        ariTimeoutMs: 0,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "https://staging.channex.io",
        apiKey: "k",
        defaultGroupId: VALID_GROUP_ID,
        standardTimeoutMs: 1500.5,
      }),
    ).toThrow(ValidationError);
  });
});

describe("parseRateLimitHeader & getRequiredCooldownSeconds", () => {
  it("parses arbitrary dynamic policy names with zero hardcoding", () => {
    const entries = parseRateLimitHeader(
      '"property-burst-10s";r=1;t=12, "api-key-minute";r=550;t=40, "brand-new-channex-policy-2027";t=7;r=0;partition="p1"',
    );

    expect(entries).toEqual([
      { policy: "property-burst-10s", remaining: 1, resetSeconds: 12 },
      { policy: "api-key-minute", remaining: 550, resetSeconds: 40 },
      {
        policy: "brand-new-channex-policy-2027",
        remaining: 0,
        resetSeconds: 7,
      },
    ]);
  });

  it("handles null, undefined, empty, whitespace, unquoted names, and skips malformed entries", () => {
    expect(parseRateLimitHeader(null)).toEqual([]);
    expect(parseRateLimitHeader(undefined)).toEqual([]);
    expect(parseRateLimitHeader("   ")).toEqual([]);
    expect(
      parseRateLimitHeader(
        'malformed-no-params, "missing-t";r=5, unquoted-policy ; R = 2 ; T = 9 , "neg";r=-1;t=5',
      ),
    ).toEqual([{ policy: "unquoted-policy", remaining: 2, resetSeconds: 9 }]);
  });

  it("computes t + 1 for the largest t among entries with remaining <= 1, or 0 if clear", () => {
    expect(getRequiredCooldownSeconds([])).toBe(0);
    expect(
      getRequiredCooldownSeconds([
        { policy: "a", remaining: 2, resetSeconds: 30 },
        { policy: "b", remaining: 550, resetSeconds: 40 },
      ]),
    ).toBe(0);

    expect(
      getRequiredCooldownSeconds([
        { policy: "property-burst-10s", remaining: 1, resetSeconds: 12 },
        { policy: "api-key-minute", remaining: 550, resetSeconds: 40 },
      ]),
    ).toBe(13);

    expect(
      getRequiredCooldownSeconds([
        { policy: "short", remaining: 1, resetSeconds: 4 },
        { policy: "longer", remaining: 0, resetSeconds: 19 },
        { policy: "plenty", remaining: 100, resetSeconds: 60 },
      ]),
    ).toBe(20);

    // Even when resetSeconds is 0, remaining <= 1 requires at least 0 + 1 = 1s cooldown
    expect(
      getRequiredCooldownSeconds([
        { policy: "immediate", remaining: 0, resetSeconds: 0 },
      ]),
    ).toBe(1);
  });
});

describe("InMemoryChannexStateStore", () => {
  it("enforces exact 8 req / 60s cap per {bucket, channexPropertyId} with deterministic clock", async () => {
    let nowMs = 1_000_000;
    const store = new InMemoryChannexStateStore({ now: () => nowMs });

    for (let i = 1; i <= 8; i += 1) {
      const slot = await store.consumeAriSlot("avail", "prop-1");
      expect(slot.allowed).toBe(true);
      expect(slot.count).toBe(i);
      expect(slot.retryAfterSeconds).toBe(0);
    }

    // 9th call in same window is rejected
    nowMs += 10_000; // 50s left
    const blocked = await store.consumeAriSlot("avail", "prop-1");
    expect(blocked.allowed).toBe(false);
    expect(blocked.count).toBe(8);
    expect(blocked.ttlMs).toBe(50_000);
    expect(blocked.retryAfterSeconds).toBe(50);

    // Isolated: same property in "restr" bucket and different property in "avail" remain allowed
    const otherBucket = await store.consumeAriSlot("restr", "prop-1");
    expect(otherBucket.allowed).toBe(true);
    expect(otherBucket.count).toBe(1);

    const otherProperty = await store.consumeAriSlot("avail", "prop-2");
    expect(otherProperty.allowed).toBe(true);
    expect(otherProperty.count).toBe(1);

    // Advance past 60s window -> resets cleanly
    nowMs += 50_000;
    const resetSlot = await store.consumeAriSlot("avail", "prop-1");
    expect(resetSlot.allowed).toBe(true);
    expect(resetSlot.count).toBe(1);
    expect(resetSlot.ttlMs).toBe(60_000);
  });

  it("isolates global vs property/avail vs property/restr cooldown scopes and expires deterministically", async () => {
    let nowMs = 5_000_000;
    const store = new InMemoryChannexStateStore(() => nowMs);

    const globalScope = { kind: "global" } as const;
    const availProp1 = {
      kind: "property",
      bucket: "avail",
      channexPropertyId: "prop-1",
    } as const;
    const restrProp1 = {
      kind: "property",
      bucket: "restr",
      channexPropertyId: "prop-1",
    } as const;
    const availProp2 = {
      kind: "property",
      bucket: "avail",
      channexPropertyId: "prop-2",
    } as const;

    await store.setCooldown(availProp1, 13_000);
    expect(await store.getCooldownMs(availProp1)).toBe(13_000);
    expect(await store.getCooldownMs(restrProp1)).toBe(0);
    expect(await store.getCooldownMs(availProp2)).toBe(0);
    expect(await store.getCooldownMs(globalScope)).toBe(0);

    // Shorter cooldown does not shorten existing longer cooldown
    await store.setCooldown(availProp1, 5_000);
    expect(await store.getCooldownMs(availProp1)).toBe(13_000);

    // Longer cooldown extends cleanly
    await store.setCooldown(availProp1, 20_000);
    expect(await store.getCooldownMs(availProp1)).toBe(20_000);

    await store.setCooldown(globalScope, 41_000);
    expect(await store.getCooldownMs(globalScope)).toBe(41_000);

    nowMs += 20_000;
    expect(await store.getCooldownMs(availProp1)).toBe(0);
    expect(await store.getCooldownMs(globalScope)).toBe(21_000);
  });

  it("tracks auth_halted circuit breaker state", async () => {
    const store = new InMemoryChannexStateStore();
    expect(await store.isAuthHalted()).toBe(false);
    await store.tripAuthHalted();
    expect(await store.isAuthHalted()).toBe(true);
    store.reset();
    expect(await store.isAuthHalted()).toBe(false);
  });
});
