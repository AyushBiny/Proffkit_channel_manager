import { describe, expect, it } from "vitest";
import {
  assertSingleChannexProperty,
  buildAvailabilityValue,
  buildRestrictionValue,
  type ChannexAvailabilityUpdate,
  type ChannexRestrictionUpdate,
  ChannexRestrictionUpdateSchema,
  chunkAriValues,
  clampAvailability,
  clampDateRangeToOperationalToday,
  compressAvailabilityRanges,
  compressRestrictionRanges,
  createChannexConfig,
  createChannexHttpClient,
  MAX_ARI_BYTES,
  MAX_ARI_VALUES_PER_REQUEST,
  pushChannexAvailability,
  pushChannexRestrictions,
  stripInheritedChildRestrictionFields,
} from "../../packages/channex-client/dist/index.js";
import {
  getHotelOperationalDate,
  getHotelTodayDate,
  ValidationError,
} from "../../packages/core/dist/index.js";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";

function makeClientWithFetchCounter(): {
  client: ReturnType<typeof createChannexHttpClient>;
  getFetchCount: () => number;
} {
  let fetches = 0;
  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "gate16_test_api_key",
    defaultGroupId: VALID_UUID,
  });
  const client = createChannexHttpClient(config, async () => {
    fetches += 1;
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return { client, getFetchCount: () => fetches };
}

function isoDateFromOffset(startIso: string, offsetDays: number): string {
  const [y, m, d] = startIso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + offsetDays))
    .toISOString()
    .slice(0, 10);
}

describe("Gate 16: ARI Schemas, Zero-Null Law, Operational Rollover & Compression", () => {
  it("rejects mixed-property ARI batches with ValidationError and 0 fetches", async () => {
    const mixedAvail: ChannexAvailabilityUpdate[] = [
      {
        property_id: "prop_A",
        room_type_id: "rt_1",
        date: "2026-12-20",
        availability: 4,
      },
      {
        property_id: "prop_B",
        room_type_id: "rt_2",
        date: "2026-12-20",
        availability: 2,
      },
    ];

    expect(() => assertSingleChannexProperty(mixedAvail)).toThrow(
      ValidationError,
    );

    const { client, getFetchCount } = makeClientWithFetchCounter();
    await expect(pushChannexAvailability(client, mixedAvail)).rejects.toThrow(
      ValidationError,
    );
    expect(getFetchCount()).toBe(0);
  });

  it("enforces Zero-Null Law (preserves only explicit max_sell: null; rejects null rate/stop_sell and min_stay shorthand)", async () => {
    // Updating only closed_to_arrival: true emits ZERO null keys
    const sparse = buildRestrictionValue({
      property_id: "prop_A",
      rate_plan_id: "rp_1",
      date: "2026-12-20",
      closed_to_arrival: true,
    });
    expect(sparse).toEqual({
      property_id: "prop_A",
      rate_plan_id: "rp_1",
      date: "2026-12-20",
      closed_to_arrival: true,
    });
    expect(Object.values(sparse ?? {})).not.toContain(null);

    // Explicit max_sell: null IS preserved
    const clearMaxSell = buildRestrictionValue({
      property_id: "prop_A",
      rate_plan_id: "rp_1",
      date: "2026-12-20",
      max_sell: null,
    });
    expect(clearMaxSell).toEqual({
      property_id: "prop_A",
      rate_plan_id: "rp_1",
      date: "2026-12-20",
      max_sell: null,
    });

    // Direct schema & push reject rate: null, stop_sell: null, and min_stay shorthand locally (0 fetches)
    const { client, getFetchCount } = makeClientWithFetchCounter();
    const invalidPayloads: unknown[] = [
      {
        property_id: "prop_A",
        rate_plan_id: "rp_1",
        date: "2026-12-20",
        rate: null,
      },
      {
        property_id: "prop_A",
        rate_plan_id: "rp_1",
        date: "2026-12-20",
        stop_sell: null,
      },
      {
        property_id: "prop_A",
        rate_plan_id: "rp_1",
        date: "2026-12-20",
        min_stay: 2,
      },
    ];

    for (const bad of invalidPayloads) {
      expect(ChannexRestrictionUpdateSchema.safeParse(bad).success).toBe(false);
      await expect(
        pushChannexRestrictions(client, [bad as ChannexRestrictionUpdate]),
      ).rejects.toThrow(ValidationError);
    }
    expect(getFetchCount()).toBe(0);
  });

  it("clamps negative freeUnits (-2 -> 0) and rejects zero/negative rates locally with 0 fetches", async () => {
    expect(clampAvailability(-2)).toBe(0);
    const builtAvail = buildAvailabilityValue({
      property_id: "prop_A",
      room_type_id: "rt_1",
      date: "2026-12-20",
      freeUnits: -2,
    });
    expect(builtAvail?.availability).toBe(0);

    const { client, getFetchCount } = makeClientWithFetchCounter();
    for (const badRate of ["0.00", "-100.00"]) {
      expect(() =>
        buildRestrictionValue({
          property_id: "prop_A",
          rate_plan_id: "rp_1",
          date: "2026-12-20",
          rate: badRate,
        }),
      ).toThrow(ValidationError);

      await expect(
        pushChannexRestrictions(client, [
          {
            property_id: "prop_A",
            rate_plan_id: "rp_1",
            date: "2026-12-20",
            rate: badRate,
          },
        ]),
      ).rejects.toThrow(ValidationError);
    }
    expect(getFetchCount()).toBe(0);
  });

  it("strips inherited fields on child CP rate plans and returns null when zero writable fields remain", () => {
    const flags = {
      inherit_rate: true,
      inherit_stop_sell: true,
      inherit_min_stay_arrival: false,
    } as const;

    const stripped = stripInheritedChildRestrictionFields(
      {
        property_id: "prop_A",
        rate_plan_id: "rp_cp_child",
        date: "2026-12-20",
        rate: "2499.00",
        stop_sell: false,
        min_stay_arrival: 2,
      },
      flags,
    );

    expect(stripped).toEqual({
      property_id: "prop_A",
      rate_plan_id: "rp_cp_child",
      date: "2026-12-20",
      min_stay_arrival: 2,
    });
    expect(stripped).not.toHaveProperty("rate");
    expect(stripped).not.toHaveProperty("stop_sell");

    // When ONLY inherited fields were present -> returns null (plan omitted completely)
    const emptyAfterStrip = stripInheritedChildRestrictionFields(
      {
        property_id: "prop_A",
        rate_plan_id: "rp_cp_child",
        date: "2026-12-20",
        rate: "2499.00",
        stop_sell: false,
      },
      flags,
    );
    expect(emptyAfterStrip).toBeNull();

    // Same behavior through buildRestrictionValue
    const builtEmpty = buildRestrictionValue(
      {
        property_id: "prop_A",
        rate_plan_id: "rp_cp_child",
        date: "2026-12-20",
        rate: "2499.00",
        stop_sell: false,
      },
      { inheritanceFlags: flags },
    );
    expect(builtEmpty).toBeNull();
  });

  it("enforces 02:00 AM operational rollover via getHotelOperationalDate while keeping getHotelTodayDate midnight clock intact", () => {
    // 01:30 AM IST on 2026-12-15 === 2026-12-14T20:00:00Z
    const ist0130 = new Date("2026-12-15T01:30:00+05:30");
    expect(getHotelTodayDate("Asia/Kolkata", ist0130)).toBe("2026-12-15");
    expect(getHotelOperationalDate("Asia/Kolkata", ist0130)).toBe("2026-12-14");

    // Before 02:00 AM IST: < 2026-12-14 dropped/clamped, 2026-12-14 preserved
    expect(
      clampDateRangeToOperationalToday(
        { date: "2026-12-13" },
        "Asia/Kolkata",
        ist0130,
      ),
    ).toBeNull();
    expect(
      clampDateRangeToOperationalToday(
        { date: "2026-12-14" },
        "Asia/Kolkata",
        ist0130,
      ),
    ).toEqual({ date: "2026-12-14" });
    expect(
      clampDateRangeToOperationalToday(
        { date_from: "2026-12-12", date_to: "2026-12-16" },
        "Asia/Kolkata",
        ist0130,
      ),
    ).toEqual({ date_from: "2026-12-14", date_to: "2026-12-16" });

    // 02:05 AM IST on 2026-12-15: operational today advances to 2026-12-15
    const ist0205 = new Date("2026-12-15T02:05:00+05:30");
    expect(getHotelTodayDate("Asia/Kolkata", ist0205)).toBe("2026-12-15");
    expect(getHotelOperationalDate("Asia/Kolkata", ist0205)).toBe("2026-12-15");

    expect(
      clampDateRangeToOperationalToday(
        { date: "2026-12-14" },
        "Asia/Kolkata",
        ist0205,
      ),
    ).toBeNull();
    expect(
      clampDateRangeToOperationalToday(
        { date_from: "2026-12-14", date_to: "2026-12-18" },
        "Asia/Kolkata",
        ist0205,
      ),
    ).toEqual({ date_from: "2026-12-15", date_to: "2026-12-18" });
  });

  it("compresses 365 identical availability days to 1 range, 365 weekday/weekend restrictions to 2 layered objects, and chunks 4,500 items into (2000, 2000, 500) < 2 MiB", () => {
    const startDate = "2026-12-15";

    // 1. 365 identical availability days -> 1 { date_from, date_to } object
    const dailyAvail: ChannexAvailabilityUpdate[] = Array.from(
      { length: 365 },
      (_, i) => ({
        property_id: "prop_A",
        room_type_id: "rt_dorm_8f",
        date: isoDateFromOffset(startDate, i),
        availability: 8,
      }),
    );
    const compressedAvail = compressAvailabilityRanges(dailyAvail);
    expect(compressedAvail).toHaveLength(1);
    expect(compressedAvail[0]).toEqual({
      property_id: "prop_A",
      room_type_id: "rt_dorm_8f",
      date_from: startDate,
      date_to: isoDateFromOffset(startDate, 364),
      availability: 8,
    });

    // 2. Last-Win weekday/weekend restriction layering -> 2 objects instead of 104+
    const dailyRestr: ChannexRestrictionUpdate[] = Array.from(
      { length: 365 },
      (_, i) => {
        const date = isoDateFromOffset(startDate, i);
        const [y, m, d] = date.split("-").map(Number) as [
          number,
          number,
          number,
        ];
        const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
        const isWeekend = dow === 5 || dow === 6;
        return {
          property_id: "prop_A",
          rate_plan_id: "rp_bar",
          date,
          rate: isWeekend ? "3500.00" : "2500.00",
          stop_sell: false,
          min_stay_arrival: 1,
        };
      },
    );
    const compressedRestr = compressRestrictionRanges(dailyRestr);
    expect(compressedRestr).toHaveLength(2);
    expect(compressedRestr[0]?.rate).toBe("2500.00");
    expect(compressedRestr[1]?.rate).toBe("3500.00");
    expect(compressedRestr[1]?.days).toEqual(["fr", "sa"]);

    // 3. 4,500 distinct daily objects -> 3 chunks (2000, 2000, 500), every chunk < 2_097_152 bytes
    const manyValues: ChannexAvailabilityUpdate[] = Array.from(
      { length: 4_500 },
      (_, i) => ({
        property_id: "prop_A",
        room_type_id: `rt_${Math.floor(i / 365)}`,
        date: isoDateFromOffset(startDate, i % 365),
        availability: i % 10,
      }),
    );

    expect(MAX_ARI_VALUES_PER_REQUEST).toBe(2_000);
    expect(MAX_ARI_BYTES).toBe(2_097_152);

    const chunks = chunkAriValues(manyValues);
    expect(chunks.map((c) => c.length)).toEqual([2_000, 2_000, 500]);

    for (const chunk of chunks) {
      const byteLength = Buffer.byteLength(
        JSON.stringify({ values: chunk }),
        "utf8",
      );
      expect(byteLength).toBeLessThan(MAX_ARI_BYTES);
    }
  });
});
