import { ValidationError } from "@proffkit/core";
import { describe, expect, it, vi } from "vitest";
import {
  ALL_CHANNEX_WEEKDAYS,
  assertSingleChannexProperty,
  buildAvailabilityValue,
  buildRestrictionValue,
  CHANNEX_ARI_FIFO_LOCK_TTL_MS,
  CHANNEX_CHANNEL_RULE_TYPES,
  CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN,
  CHANNEX_RATE_LIMIT_PROP_PER_MIN,
  CHANNEX_RATE_LIMIT_ROUTE_PER_MIN,
  CHANNEX_RATE_LIMIT_WINDOW_SECONDS,
  ChannexAvailabilityUpdateSchema,
  ChannexChannelRuleSchema,
  ChannexRateLimitError,
  ChannexRestrictionUpdateSchema,
  chunkAriValues,
  clampAvailability,
  clampDateRangeToOperationalToday,
  compressAvailabilityRanges,
  compressRestrictionRanges,
  createChannexConfig,
  createChannexHttpClient,
  deleteChannexAvailabilityRule,
  type FetchLike,
  listChannexAvailabilityRules,
  MAX_ARI_BYTES,
  MAX_ARI_VALUES_PER_REQUEST,
  MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL,
  pollChannexTask,
  pushChannexAvailability,
  pushChannexRestrictions,
  readChannexAvailability,
  readChannexRestrictions,
  stripInheritedChildRestrictionFields,
  upsertChannexAvailabilityRule,
  verifyAriReadback,
} from "../src/index.js";
import { InMemoryChannexStateStore } from "./helpers/in-memory-store.js";

const VALID_GROUP_ID = "11111111-2222-4333-8444-555555555555";

function makeConfig() {
  return createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "test_ari_secret_key",
    defaultGroupId: VALID_GROUP_ID,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function addDays(baseIso: string, offset: number): string {
  const [y, m, d] = baseIso.split("-").map(Number);
  const ms = Date.UTC(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + offset);
  return new Date(ms).toISOString().slice(0, 10);
}

describe("4-Layer Rate Limit Constants, InMemoryChannexStateStore & FIFO Locks", () => {
  it("exports canonical Dec 14, 2026 Channex rate-limit and FIFO lock constants", () => {
    expect(CHANNEX_RATE_LIMIT_PROP_PER_MIN).toBe(8);
    expect(CHANNEX_RATE_LIMIT_ROUTE_PER_MIN).toBe(240);
    expect(CHANNEX_RATE_LIMIT_GLOBAL_PER_MIN).toBe(500);
    expect(CHANNEX_RATE_LIMIT_WINDOW_SECONDS).toBe(60);
    expect(CHANNEX_ARI_FIFO_LOCK_TTL_MS).toBe(30_000);
    expect(ALL_CHANNEX_WEEKDAYS).toEqual([
      "mo",
      "tu",
      "we",
      "th",
      "fr",
      "sa",
      "su",
    ]);
    expect(CHANNEX_CHANNEL_RULE_TYPES).toEqual([
      "close_out",
      "availability_offset",
      "max_availability",
    ]);
    expect(MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL).toBe(50);
  });

  it("enforces all 4 layers (8/min prop, 240/min route, 500/min global) atomically without leaking counts on rejection", async () => {
    let nowMs = 1_700_000_000_000;
    const store = new InMemoryChannexStateStore({ now: () => nowMs });

    // Fill 30 properties x 8 avail requests = 240 avail requests (exact route cap)
    for (let p = 1; p <= 30; p += 1) {
      const propId = `prop-${p}`;
      for (let i = 1; i <= 8; i += 1) {
        const res = await store.consumeAriSlot("avail", propId);
        expect(res.allowed).toBe(true);
        expect(res.count).toBe(i);
        expect(res.propertyCount).toBe(i);
        expect(res.routeCount).toBe((p - 1) * 8 + i);
        expect(res.globalCount).toBe((p - 1) * 8 + i);
      }
      // 9th call on same property hits Layer 1 ("property") and does NOT increment route/global
      const propBlocked = await store.consumeAriSlot("avail", propId);
      expect(propBlocked.allowed).toBe(false);
      expect(propBlocked.blockedLayer).toBe("property");
      expect(propBlocked.routeCount).toBe(p * 8);
      expect(propBlocked.globalCount).toBe(p * 8);
    }

    // 241st avail call on a brand-new property hits Layer 3 ("route")
    const routeBlocked = await store.consumeAriSlot("avail", "prop-31");
    expect(routeBlocked.allowed).toBe(false);
    expect(routeBlocked.blockedLayer).toBe("route");
    expect(routeBlocked.count).toBe(240);
    expect(routeBlocked.propertyCount).toBe(0);
    expect(routeBlocked.routeCount).toBe(240);
    expect(routeBlocked.globalCount).toBe(240);
    expect(routeBlocked.retryAfterSeconds).toBe(60);

    // Layer 2 ("restr") route is isolated and still allowed!
    const restrAllowed = await store.consumeAriSlot("restr", "prop-31");
    expect(restrAllowed.allowed).toBe(true);
    expect(restrAllowed.routeCount).toBe(1);
    expect(restrAllowed.globalCount).toBe(241);

    // Test Layer 4 ("global") cap cleanly using configurable route cap >= 300
    const globalStore = new InMemoryChannexStateStore({
      now: () => nowMs,
      propLimitPerMin: 50,
      routeLimitPerMin: 300,
      globalLimitPerMin: 500,
    });
    for (let i = 0; i < 250; i += 1) {
      const a = await globalStore.consumeAriSlot("avail", `g-prop-${i % 10}`);
      const r = await globalStore.consumeAriSlot("restr", `g-prop-${i % 10}`);
      expect(a.allowed).toBe(true);
      expect(r.allowed).toBe(true);
    }
    const globalBlocked = await globalStore.consumeAriSlot(
      "avail",
      "g-prop-fresh",
    );
    expect(globalBlocked.allowed).toBe(false);
    expect(globalBlocked.blockedLayer).toBe("global");
    expect(globalBlocked.globalCount).toBe(500);
    expect(globalBlocked.propertyCount).toBe(0);
    expect(globalBlocked.retryAfterSeconds).toBe(60);

    // Advancing 60s clears all windows
    nowMs += 60_000;
    const afterWindow = await globalStore.consumeAriSlot(
      "avail",
      "g-prop-fresh",
    );
    expect(afterWindow.allowed).toBe(true);
    expect(afterWindow.globalCount).toBe(1);
  });

  it("enforces token-verified FIFO ARI lock with 30s default TTL and compare-and-delete release", async () => {
    let nowMs = 2_000_000;
    const store = new InMemoryChannexStateStore(() => nowMs);

    expect(await store.acquireAriLock("avail", "prop-1", "tok-A")).toBe(true);
    // Concurrent acquire on same (bucket, prop) fails
    expect(await store.acquireAriLock("avail", "prop-1", "tok-B")).toBe(false);
    // Different bucket or property succeeds independently
    expect(await store.acquireAriLock("restr", "prop-1", "tok-B")).toBe(true);
    expect(await store.acquireAriLock("avail", "prop-2", "tok-C")).toBe(true);

    // Wrong token CANNOT release lock
    expect(await store.releaseAriLock("avail", "prop-1", "tok-WRONG")).toBe(
      false,
    );
    expect(await store.acquireAriLock("avail", "prop-1", "tok-B")).toBe(false);

    // Matching token releases cleanly
    expect(await store.releaseAriLock("avail", "prop-1", "tok-A")).toBe(true);
    expect(await store.releaseAriLock("avail", "prop-1", "tok-A")).toBe(false);
    expect(await store.acquireAriLock("avail", "prop-1", "tok-B")).toBe(true);

    // Default 30s TTL expires lock automatically
    nowMs += CHANNEX_ARI_FIFO_LOCK_TTL_MS - 1;
    expect(await store.acquireAriLock("avail", "prop-1", "tok-D")).toBe(false);
    nowMs += 1;
    expect(await store.acquireAriLock("avail", "prop-1", "tok-D")).toBe(true);
  });
});

describe("ARI Schemas, Zero-Null Law, 02:00 AM Rollover & Inheritance Stripping", () => {
  it("validates availability updates and enforces date / date_from+date_to mutual exclusivity", () => {
    expect(
      ChannexAvailabilityUpdateSchema.parse({
        property_id: "prop-1",
        room_type_id: "rt-1",
        date: "2026-06-01",
        availability: 4,
      }),
    ).toEqual({
      property_id: "prop-1",
      room_type_id: "rt-1",
      date: "2026-06-01",
      availability: 4,
    });

    expect(
      ChannexAvailabilityUpdateSchema.safeParse({
        property_id: "prop-1",
        room_type_id: "rt-1",
        date: "2026-06-01",
        date_from: "2026-06-01",
        date_to: "2026-06-05",
        availability: 4,
      }).success,
    ).toBe(false);

    expect(
      ChannexAvailabilityUpdateSchema.safeParse({
        property_id: "prop-1",
        room_type_id: "rt-1",
        date_from: "2026-06-05",
        date_to: "2026-06-01",
        availability: 4,
      }).success,
    ).toBe(false);

    expect(
      ChannexAvailabilityUpdateSchema.safeParse({
        property_id: "prop-1",
        room_type_id: "rt-1",
        date: "2026-06-01",
        availability: -1,
      }).success,
    ).toBe(false);
  });

  it("enforces strict zero-null law (only max_sell may be null), bans min_stay shorthand, and requires rate > 0", () => {
    // max_sell: null IS explicitly permitted
    expect(
      ChannexRestrictionUpdateSchema.parse({
        property_id: "prop-1",
        rate_plan_id: "rp-1",
        date: "2026-06-01",
        max_sell: null,
      }),
    ).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-1",
      date: "2026-06-01",
      max_sell: null,
    });

    // per_person rates array with positive decimals succeeds
    expect(
      ChannexRestrictionUpdateSchema.parse({
        property_id: "prop-1",
        rate_plan_id: "rp-1",
        date_from: "2026-06-01",
        date_to: "2026-06-10",
        days: ["fr", "sa"],
        rates: [
          { occupancy: 1, rate: "2000.00" },
          { occupancy: 2, rate: "2800.00" },
        ],
      }),
    ).toMatchObject({
      property_id: "prop-1",
      rate_plan_id: "rp-1",
      days: ["fr", "sa"],
    });

    // Zero-null law: every non-max_sell field MUST reject null
    const nullForbiddenFields = [
      "rate",
      "rates",
      "stop_sell",
      "closed_to_arrival",
      "closed_to_departure",
      "min_stay_arrival",
      "min_stay_through",
      "max_stay",
      "availability_offset",
      "days",
    ] as const;

    for (const field of nullForbiddenFields) {
      const res = ChannexRestrictionUpdateSchema.safeParse({
        property_id: "prop-1",
        rate_plan_id: "rp-1",
        date: "2026-06-01",
        rate: "3000.00",
        [field]: null,
      });
      expect(res.success, `${field}: null must be rejected`).toBe(false);
    }

    // min_stay shorthand is strictly banned
    const minStayRes = ChannexRestrictionUpdateSchema.safeParse({
      property_id: "prop-1",
      rate_plan_id: "rp-1",
      date: "2026-06-01",
      min_stay: 2,
    });
    expect(minStayRes.success).toBe(false);

    // Zero or negative rates are strictly rejected
    for (const badRate of ["0", "0.00", "-100.00", ""]) {
      const rateRes = ChannexRestrictionUpdateSchema.safeParse({
        property_id: "prop-1",
        rate_plan_id: "rp-1",
        date: "2026-06-01",
        rate: badRate,
      });
      expect(rateRes.success, `rate "${badRate}" must be rejected`).toBe(false);
    }
  });

  it("clamps availability, enforces single property, and clamps past dates using 02:00 AM operational rollover", () => {
    expect(clampAvailability(-7)).toBe(0);
    expect(clampAvailability(-0)).toBe(0);
    expect(clampAvailability(5.9)).toBe(5);

    expect(
      assertSingleChannexProperty([
        { property_id: "prop-A" },
        { property_id: "prop-A" },
      ]),
    ).toBe("prop-A");
    expect(() => assertSingleChannexProperty([])).toThrow(ValidationError);
    expect(() =>
      assertSingleChannexProperty([
        { property_id: "prop-A" },
        { property_id: "prop-B" },
      ]),
    ).toThrow(ValidationError);

    // 01:30 AM IST on 2026-04-10 -> operational date is STILL 2026-04-09!
    const beforeRollover = "2026-04-10T01:30:00+05:30";
    expect(
      clampDateRangeToOperationalToday(
        { date: "2026-04-09" },
        "Asia/Kolkata",
        beforeRollover,
      ),
    ).toEqual({ date: "2026-04-09" });
    expect(
      clampDateRangeToOperationalToday(
        { date: "2026-04-08" },
        "Asia/Kolkata",
        beforeRollover,
      ),
    ).toBeNull();

    // 02:00 AM IST on 2026-04-10 -> operational date rolls over to 2026-04-10!
    const atRollover = "2026-04-10T02:00:00+05:30";
    expect(
      clampDateRangeToOperationalToday(
        { date: "2026-04-09" },
        "Asia/Kolkata",
        atRollover,
      ),
    ).toBeNull();
    expect(
      clampDateRangeToOperationalToday(
        { date_from: "2026-04-07", date_to: "2026-04-12" },
        "Asia/Kolkata",
        atRollover,
      ),
    ).toEqual({ date_from: "2026-04-10", date_to: "2026-04-12" });
    expect(
      clampDateRangeToOperationalToday(
        { date_from: "2026-04-01", date_to: "2026-04-09" },
        "Asia/Kolkata",
        atRollover,
      ),
    ).toBeNull();
  });

  it("strips inherited child rate plan fields and builds zero-null sparse payloads via formatChannexDecimal", () => {
    // Partial inheritance: strip inherited rate & stop_sell, keep min_stay_arrival
    const partial = stripInheritedChildRestrictionFields(
      {
        property_id: "prop-1",
        rate_plan_id: "rp-child",
        date: "2026-05-01",
        rate: "3000.00",
        stop_sell: false,
        min_stay_arrival: 2,
      },
      { inherit_rate: true, inherit_stop_sell: true },
    );
    expect(partial).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-child",
      date: "2026-05-01",
      min_stay_arrival: 2,
    });

    // All fields inherited -> returns null (omit child plan completely!)
    const fullyInherited = stripInheritedChildRestrictionFields(
      {
        property_id: "prop-1",
        rate_plan_id: "rp-child",
        date: "2026-05-01",
        rate: "3000.00",
        stop_sell: true,
      },
      { inherit_rate: true, inherit_stop_sell: true },
    );
    expect(fullyInherited).toBeNull();

    // buildAvailabilityValue clamps negative inventory and past dates
    expect(
      buildAvailabilityValue(
        {
          property_id: "prop-1",
          room_type_id: "rt-1",
          date_from: "2026-04-08",
          date_to: "2026-04-12",
          freeUnits: -3,
        },
        { timezone: "Asia/Kolkata", now: "2026-04-10T02:00:00+05:30" },
      ),
    ).toEqual({
      property_id: "prop-1",
      room_type_id: "rt-1",
      date_from: "2026-04-10",
      date_to: "2026-04-12",
      availability: 0,
    });

    // buildRestrictionValue formats minor units via formatChannexDecimal, strips non-max_sell nulls, preserves max_sell: null
    const built = buildRestrictionValue(
      {
        property_id: "prop-1",
        rate_plan_id: "rp-1",
        date: "2026-05-10",
        rate: 250_000n, // INR 2500.00
        stop_sell: null,
        closed_to_arrival: undefined,
        max_sell: null,
      },
      { currency: "INR" },
    );
    expect(built).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-1",
      date: "2026-05-10",
      rate: "2500.00",
      max_sell: null,
    });
    expect("stop_sell" in (built ?? {})).toBe(false);
    expect("closed_to_arrival" in (built ?? {})).toBe(false);

    // Zero minor-unit rate -> formatted as "0.00" -> rejected by positive rate rule
    expect(() =>
      buildRestrictionValue(
        {
          property_id: "prop-1",
          rate_plan_id: "rp-1",
          date: "2026-05-10",
          rate: 0n,
        },
        { currency: "INR" },
      ),
    ).toThrow(ValidationError);

    // JPY (0 decimals) & KWD (3 decimals)
    expect(
      buildRestrictionValue(
        {
          property_id: "prop-1",
          rate_plan_id: "rp-jpy",
          date: "2026-05-10",
          rate: 15_000n,
        },
        { currency: "JPY" },
      )?.rate,
    ).toBe("15000");

    expect(
      buildRestrictionValue(
        {
          property_id: "prop-1",
          rate_plan_id: "rp-kwd",
          date: "2026-05-10",
          rate: 15_500n,
        },
        { currency: "KWD" },
      )?.rate,
    ).toBe("15.500");
  });
});

describe("ARI Range Compression, Last-Win Layering & Dual-Guard Chunking", () => {
  it("compresses 365 identical daily availability records into 1 { date_from, date_to } object", () => {
    const daily = Array.from({ length: 365 }, (_, idx) => ({
      property_id: "prop-1",
      room_type_id: "rt-1",
      date: addDays("2026-01-01", idx),
      availability: 7,
    }));

    const compressed = compressAvailabilityRanges(daily);
    expect(compressed).toEqual([
      {
        property_id: "prop-1",
        room_type_id: "rt-1",
        date_from: "2026-01-01",
        date_to: "2026-12-31",
        availability: 7,
      },
    ]);
  });

  it("compresses 365 days of weekday/weekend restrictions into strictly 2 Last-Win layered objects instead of 104+ runs", () => {
    const daily = Array.from({ length: 365 }, (_, idx) => {
      const date = addDays("2026-01-01", idx);
      const utcDay = new Date(`${date}T00:00:00Z`).getUTCDay(); // 5 = Fri, 6 = Sat
      const isWeekend = utcDay === 5 || utcDay === 6;
      return {
        property_id: "prop-1",
        rate_plan_id: "rp-bar",
        date,
        rate: isWeekend ? "4500.00" : "3000.00",
        min_stay_arrival: isWeekend ? 2 : 1,
      };
    });

    const compressed = compressRestrictionRanges(daily);
    expect(compressed).toHaveLength(2);
    expect(compressed[0]).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-bar",
      date_from: "2026-01-01",
      date_to: "2026-12-31",
      rate: "3000.00",
      min_stay_arrival: 1,
    });
    expect(compressed[1]).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-bar",
      date_from: "2026-01-01",
      date_to: "2026-12-31",
      days: ["fr", "sa"],
      rate: "4500.00",
      min_stay_arrival: 2,
    });
  });

  it("supports holiday exception dates on top of Last-Win weekday/weekend layering (3 objects vs 106)", () => {
    const daily = Array.from({ length: 365 }, (_, idx) => {
      const date = addDays("2026-01-01", idx);
      const utcDay = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sun, 6 = Sat
      const isWeekend = utcDay === 6 || utcDay === 0;
      const rate =
        date === "2026-12-25" ? "9000.00" : isWeekend ? "5000.00" : "3200.00";
      return {
        property_id: "prop-1",
        rate_plan_id: "rp-bar",
        date,
        rate,
      };
    });

    const compressed = compressRestrictionRanges(daily);
    expect(compressed).toHaveLength(3);
    expect(compressed[0]).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-bar",
      date_from: "2026-01-01",
      date_to: "2026-12-31",
      rate: "3200.00",
    });
    expect(compressed[1]).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-bar",
      date_from: "2026-01-01",
      date_to: "2026-12-31",
      days: ["sa", "su"],
      rate: "5000.00",
    });
    expect(compressed[2]).toEqual({
      property_id: "prop-1",
      rate_plan_id: "rp-bar",
      date: "2026-12-25",
      rate: "9000.00",
    });
  });

  it("chunks 4,500 distinct ARI items into [2000, 2000, 500] and guarantees every chunk < 2 MiB UTF-8 bytes", () => {
    expect(MAX_ARI_VALUES_PER_REQUEST).toBe(2_000);
    expect(MAX_ARI_BYTES).toBe(2_097_152);

    const items = Array.from({ length: 4_500 }, (_, i) => ({
      property_id: "prop-1",
      room_type_id: `rt-${i % 15}`,
      date: addDays("2026-01-01", i % 365),
      availability: i % 10,
    }));

    const chunks = chunkAriValues(items);
    expect(chunks.map((c) => c.length)).toEqual([2000, 2000, 500]);

    const encoder = new TextEncoder();
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_ARI_VALUES_PER_REQUEST);
      const byteSize = encoder.encode(
        JSON.stringify({ values: chunk }),
      ).byteLength;
      expect(byteSize).toBeLessThan(MAX_ARI_BYTES);
    }

    // Byte ceiling guard triggers even when count < 2000
    const heavyItems = Array.from({ length: 10 }, (_, idx) => ({
      id: idx,
      pad: "x".repeat(400_000),
    }));
    const byteChunks = chunkAriValues(heavyItems);
    expect(byteChunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of byteChunks) {
      expect(
        encoder.encode(JSON.stringify({ values: chunk })).byteLength,
      ).toBeLessThan(MAX_ARI_BYTES);
    }
  });
});

describe("ARI Push (Pre-Flight Validation, Warnings Inspection & Rate Limit Integration)", () => {
  it("aborts pre-flight with 0 fetches on mixed property_id, zero/null rates, or min_stay shorthand", async () => {
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: [{ id: "task-1" }] }),
    );
    const client = createChannexHttpClient(makeConfig(), mockFetch);

    await expect(
      pushChannexAvailability(client, [
        {
          property_id: "prop-A",
          room_type_id: "rt-1",
          date: "2026-06-01",
          availability: 2,
        },
        {
          property_id: "prop-B",
          room_type_id: "rt-2",
          date: "2026-06-01",
          availability: 3,
        },
      ]),
    ).rejects.toThrow(ValidationError);

    await expect(
      pushChannexRestrictions(client, [
        {
          property_id: "prop-A",
          rate_plan_id: "rp-1",
          date: "2026-06-01",
          rate: "0.00",
        },
      ]),
    ).rejects.toThrow(ValidationError);

    await expect(
      pushChannexRestrictions(client, [
        {
          property_id: "prop-A",
          rate_plan_id: "rp-1",
          date: "2026-06-01",
          min_stay: 2,
        } as unknown as Parameters<typeof pushChannexRestrictions>[1][number],
      ]),
    ).rejects.toThrow(ValidationError);

    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("classifies SUCCEEDED, PARTIAL_WARNING, and REJECTED_WARNING with min_price/max_price alert and ZERO retries", async () => {
    const store = new InMemoryChannexStateStore();
    const mockFetch = vi.fn<FetchLike>();
    const client = createChannexHttpClient(makeConfig(), mockFetch, {
      stateStore: store,
    });

    // 1. Clean SUCCEEDED
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        data: [{ id: "task-avail-100", type: "task" }],
        meta: { warnings: [] },
      }),
    );
    const okRes = await pushChannexAvailability(client, [
      {
        property_id: "prop-1",
        room_type_id: "rt-1",
        date: "2026-06-01",
        availability: 5,
      },
    ]);
    expect(okRes.status).toBe("SUCCEEDED");
    expect(okRes.channexTaskId).toBe("task-avail-100");
    expect(okRes.warnings).toEqual([]);
    expect(okRes.hasPriceBoundWarning).toBe(false);
    expect(okRes.acceptedCount).toBe(1);

    // 2. PARTIAL_WARNING (warnings present + data.length > 0, never retried)
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        data: [{ id: "task-restr-200", type: "task" }],
        meta: {
          warnings: [
            {
              warning: "Rate 500.00 is below property min_price 1000.00",
              date: "2026-06-02",
            },
          ],
        },
      }),
    );
    const partialRes = await pushChannexRestrictions(client, [
      {
        property_id: "prop-1",
        rate_plan_id: "rp-1",
        date: "2026-06-02",
        rate: "500.00",
      },
    ]);
    expect(partialRes.status).toBe("PARTIAL_WARNING");
    expect(partialRes.channexTaskId).toBe("task-restr-200");
    expect(partialRes.hasPriceBoundWarning).toBe(true);
    expect(partialRes.warnings).toHaveLength(1);
    expect(partialRes.acceptedCount).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // 3. REJECTED_WARNING (warnings present + data: [], never retried)
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        data: [],
        meta: {
          warnings: [
            "Rate 999999.00 exceeds property max_price 50000.00; value rejected",
          ],
        },
      }),
    );
    const rejectedRes = await pushChannexRestrictions(client, [
      {
        property_id: "prop-1",
        rate_plan_id: "rp-1",
        date: "2026-06-03",
        rate: "999999.00",
      },
    ]);
    expect(rejectedRes.status).toBe("REJECTED_WARNING");
    expect(rejectedRes.channexTaskId).toBeNull();
    expect(rejectedRes.hasPriceBoundWarning).toBe(true);
    expect(rejectedRes.acceptedCount).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Verify 4-layer rate limiter engaged for avail vs restr
    for (let i = 0; i < 7; i += 1) {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: [{ id: `t-${i}` }] }),
      );
      await pushChannexAvailability(client, [
        {
          property_id: "prop-1",
          room_type_id: "rt-1",
          date: "2026-06-01",
          availability: i,
        },
      ]);
    }
    // 9th avail push for prop-1 is blocked pre-flight by ChannexRateLimitError!
    await expect(
      pushChannexAvailability(client, [
        {
          property_id: "prop-1",
          room_type_id: "rt-1",
          date: "2026-06-01",
          availability: 9,
        },
      ]),
    ).rejects.toBeInstanceOf(ChannexRateLimitError);
  });
});

describe("ARI Readback Verification & Task Polling", () => {
  it("flags empty { data: {} } strictly as DRIFT_OR_MISSING_PROPERTY (NEVER SYNCED)", async () => {
    const requestedUrls: string[] = [];
    const mockFetch = vi.fn<FetchLike>(async (input) => {
      requestedUrls.push(String(input));
      return jsonResponse({ data: {} });
    });
    const client = createChannexHttpClient(makeConfig(), mockFetch);

    const availRead = await readChannexAvailability(client, {
      propertyId: "prop-missing",
      dateFrom: "2026-06-01",
      dateTo: "2026-06-07",
      roomTypeId: "rt-1",
    });
    expect(availRead.isEmpty).toBe(true);
    expect(requestedUrls[0]).toBe(
      "https://staging.channex.io/api/v1/availability?filter[property_id]=prop-missing&filter[date][gte]=2026-06-01&filter[date][lte]=2026-06-07&filter[room_type_id]=rt-1",
    );

    const restrRead = await readChannexRestrictions(client, {
      propertyId: "prop-missing",
      dateFrom: "2026-06-01",
      dateTo: "2026-06-07",
      restrictions: ["rate", "stop_sell"],
    });
    expect(restrRead.isEmpty).toBe(true);
    expect(requestedUrls[1]).toBe(
      "https://staging.channex.io/api/v1/restrictions?filter[property_id]=prop-missing&filter[date][gte]=2026-06-01&filter[date][lte]=2026-06-07&filter[restrictions]=rate%2Cstop_sell",
    );

    const verifyRes = await verifyAriReadback(client, {
      propertyId: "prop-missing",
      dateFrom: "2026-06-01",
      dateTo: "2026-06-07",
      availability: [
        { roomTypeId: "rt-1", date: "2026-06-01", availability: 3 },
      ],
    });
    expect(verifyRes.status).toBe("DRIFT_OR_MISSING_PROPERTY");
    expect(verifyRes.availabilityEmpty).toBe(true);
  });

  it("handles Channex stop_sell=true quirk when availability===0, detects genuine mismatches, and polls tasks in a single check", async () => {
    const mockFetch = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.includes("/api/v1/availability")) {
        return jsonResponse({
          data: {
            "rt-1": {
              "2026-06-01": 0,
              "2026-06-02": 4,
            },
          },
        });
      }
      if (url.includes("/api/v1/restrictions")) {
        return jsonResponse({
          data: {
            "rp-1": {
              "2026-06-01": { rate: "3500.00", stop_sell: true },
              "2026-06-02": { rate: "3500.00", stop_sell: false },
            },
          },
        });
      }
      if (url.includes("/api/v1/tasks/task-999")) {
        return jsonResponse({
          data: {
            id: "task-999",
            attributes: {
              status: "succeeded",
              finished_at: "2026-06-01T10:00:00Z",
            },
          },
        });
      }
      return jsonResponse({ data: {} });
    });

    const client = createChannexHttpClient(makeConfig(), mockFetch);

    // stop_sell: true on 2026-06-01 is accepted as SYNCED because availability === 0
    const synced = await verifyAriReadback(client, {
      propertyId: "prop-1",
      dateFrom: "2026-06-01",
      dateTo: "2026-06-02",
      availability: [
        { roomTypeId: "rt-1", date: "2026-06-01", availability: 0 },
        { roomTypeId: "rt-1", date: "2026-06-02", availability: 4 },
      ],
      restrictions: [
        {
          ratePlanId: "rp-1",
          roomTypeId: "rt-1",
          date: "2026-06-01",
          rate: "3500.00",
          stop_sell: false,
        },
        {
          ratePlanId: "rp-1",
          roomTypeId: "rt-1",
          date: "2026-06-02",
          rate: "3500.00",
          stop_sell: false,
        },
      ],
    });
    expect(synced.status).toBe("SYNCED");
    expect(synced.mismatches).toEqual([]);

    // Genuine rate mismatch is flagged
    const drifted = await verifyAriReadback(client, {
      propertyId: "prop-1",
      dateFrom: "2026-06-01",
      dateTo: "2026-06-02",
      restrictions: [
        {
          ratePlanId: "rp-1",
          date: "2026-06-02",
          rate: "4200.00",
        },
      ],
    });
    expect(drifted.status).toBe("MISMATCH");
    expect(drifted.mismatches).toEqual([
      {
        kind: "restriction",
        entityId: "rp-1",
        date: "2026-06-02",
        field: "rate",
        expected: "4200.00",
        actual: "3500.00",
      },
    ]);

    // Single-shot task check
    const taskRes = await pollChannexTask(client, "task-999");
    expect(taskRes.taskId).toBe("task-999");
    expect(taskRes.status).toBe("succeeded");
    expect(taskRes.succeeded).toBe(true);
    expect(taskRes.failed).toBe(false);
    expect(taskRes.pending).toBe(false);
    expect(taskRes.finishedAt).toBe("2026-06-01T10:00:00Z");
  });
});

describe("Channel Availability Rules Pre-Flight Guards & CRUD", () => {
  it("rejects days: [], end_date <= start_date, invalid type/value combos, and >=50 rules/channel with 0 fetches", async () => {
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: { id: "rule-1" } }),
    );
    const client = createChannexHttpClient(makeConfig(), mockFetch);

    const validBase = {
      property_id: "prop-1",
      title: "Peak OTA Cap",
      type: "max_availability" as const,
      value: 2,
      start_date: "2026-07-01",
      end_date: "2026-07-10",
      days: ["fr", "sa"] as const,
      affected_channels: ["ch-booking"],
      affected_room_types: ["rt-deluxe"],
    };

    // days: [] rejected
    await expect(
      upsertChannexAvailabilityRule(client, { ...validBase, days: [] }),
    ).rejects.toThrow(ValidationError);

    // end_date === start_date rejected
    await expect(
      upsertChannexAvailabilityRule(client, {
        ...validBase,
        start_date: "2026-07-01",
        end_date: "2026-07-01",
      }),
    ).rejects.toThrow(ValidationError);

    // end_date < start_date rejected
    await expect(
      upsertChannexAvailabilityRule(client, {
        ...validBase,
        start_date: "2026-07-10",
        end_date: "2026-07-01",
      }),
    ).rejects.toThrow(ValidationError);

    // close_out with non-null value rejected
    expect(
      ChannexChannelRuleSchema.safeParse({
        ...validBase,
        type: "close_out",
        value: 0,
      }).success,
    ).toBe(false);

    // availability_offset with value 0 rejected (must be >= 1)
    expect(
      ChannexChannelRuleSchema.safeParse({
        ...validBase,
        type: "availability_offset",
        value: 0,
      }).success,
    ).toBe(false);

    // max_availability with value -1 rejected (must be >= 0)
    expect(
      ChannexChannelRuleSchema.safeParse({
        ...validBase,
        type: "max_availability",
        value: -1,
      }).success,
    ).toBe(false);

    // Max 50 rules per channel cap enforced locally with 0 fetches
    await expect(
      upsertChannexAvailabilityRule(client, validBase, {
        existingRuleCountForChannel: 50,
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      upsertChannexAvailabilityRule(client, validBase, {
        existingRuleCountForChannel: { "ch-booking": 50 },
      }),
    ).rejects.toThrow(ValidationError);

    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("sanitizes title and performs list, create, update, and delete on /api/v1/channel_availability_rules", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const mockFetch = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as unknown)
          : undefined;
      calls.push({ method, url, body });

      if (method === "GET") {
        return jsonResponse({
          data: [{ id: "rule-existing-1" }],
          meta: { page: 1, limit: 100, total: 1 },
        });
      }
      if (method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ data: { id: "rule-new-42" } }, 200);
    });

    const client = createChannexHttpClient(makeConfig(), mockFetch);

    // List
    const listRes = await listChannexAvailabilityRules(
      client,
      "prop-1",
      "ch-mmt",
    );
    expect(listRes.items).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://staging.channex.io/api/v1/channel_availability_rules?filter[property_id]=prop-1&filter[channel_id]=ch-mmt&pagination[page]=1&pagination[limit]=100",
    );

    // Create with XSS/template title sanitized cleanly
    const created = await upsertChannexAvailabilityRule(
      client,
      {
        property_id: "prop-1",
        title: "Diwali <script>evil()</script> {{7*7}} Closeout; --",
        type: "close_out",
        value: null,
        start_date: "2026-10-20",
        end_date: null,
        days: ["mo", "tu", "we", "th", "fr", "sa", "su"],
        affected_channels: ["ch-mmt"],
        affected_room_types: ["rt-1"],
      },
      { existingRuleCountForChannel: 49 },
    );
    expect(created.id).toBe("rule-new-42");
    expect(created.payload.title).toBe("Diwali Closeout");
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.url).toBe(
      "https://staging.channex.io/api/v1/channel_availability_rules",
    );

    // Update
    const updated = await upsertChannexAvailabilityRule(
      client,
      {
        property_id: "prop-1",
        title: "Diwali Offset",
        type: "availability_offset",
        value: 2,
        start_date: "2026-10-20",
        end_date: "2026-10-25",
        days: ["fr", "sa"],
        affected_channels: ["ch-mmt"],
        affected_room_types: ["rt-1"],
      },
      { existingRuleId: "rule-new-42" },
    );
    expect(updated.id).toBe("rule-new-42");
    expect(calls[2]?.method).toBe("PUT");
    expect(calls[2]?.url).toBe(
      "https://staging.channex.io/api/v1/channel_availability_rules/rule-new-42",
    );

    // Delete
    const deleted = await deleteChannexAvailabilityRule(client, "rule-new-42", {
      channexPropertyId: "prop-1",
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.id).toBe("rule-new-42");
    expect(calls[3]?.method).toBe("DELETE");
    expect(calls[3]?.url).toBe(
      "https://staging.channex.io/api/v1/channel_availability_rules/rule-new-42",
    );
  });
});
