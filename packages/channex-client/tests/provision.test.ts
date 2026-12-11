import { ConflictError, ValidationError } from "@proffkit/core";
import { describe, expect, it, vi } from "vitest";
import {
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  CHANNEX_BLOCKED_PROPERTY_TYPES,
  CHANNEX_LOCKED_PROPERTY_SETTINGS,
  ChannexLockedPropertySettingsSchema,
  type ChannexPropertyInput,
  type ChannexRatePlanInput,
  type ChannexRoomTypeInput,
  type ChannexTaxInput,
  type ChannexTaxSetPutInput,
  computeChannexSyncHash,
  createChannexConfig,
  createChannexHotelPolicy,
  createChannexHttpClient,
  createChannexProperty,
  deleteChannexProperty,
  deleteChannexRatePlan,
  deleteChannexRoomType,
  deleteChannexTax,
  deleteChannexTaxSet,
  type FetchLike,
  listChannexPropertyOptions,
  listChannexRatePlanOptions,
  listChannexRoomTypeOptions,
  syncEntityToChannex,
  updateChannexHotelPolicy,
  updateChannexProperty,
  updateChannexTaxSet,
  upsertChannexRatePlan,
  upsertChannexRoomType,
  upsertChannexTax,
  upsertChannexTaxSet,
  validateChannexHotelPolicy,
  validateChannexProperty,
  validateChannexRatePlan,
  validateChannexRoomType,
  validateChannexTax,
  validateChannexTaxSetPut,
  validateRatePlanUpdateImmutability,
} from "../src/index.js";

const VALID_GROUP_ID = "11111111-2222-4333-8444-555555555555";

function createTestClient(fetchImpl: FetchLike) {
  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "staging-secret-key",
    defaultGroupId: VALID_GROUP_ID,
  });
  return createChannexHttpClient(config, fetchImpl);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function validPropertyInput(
  overrides: Partial<ChannexPropertyInput> = {},
): ChannexPropertyInput {
  return {
    title: "Grand Proffkit Hotel",
    property_type: "hotel",
    currency: "INR",
    email: "ops@grandproffkit.com",
    phone: "+91-9876543210",
    address: "12 MG Road",
    city: "Bengaluru",
    state: "Karnataka",
    zip_code: "560001",
    country: "IN",
    timezone: "Asia/Kolkata",
    latitude: "12.9716",
    longitude: "77.5946",
    min_price: "500.00",
    max_price: "50000.00",
    ...overrides,
  };
}

function validHotelPolicyInput(overrides: Record<string, unknown> = {}) {
  return {
    property_id: "prop-1",
    title: "Standard Hotel Policy",
    currency: "INR",
    checkin_from_time: "14:00",
    checkin_to_time: "23:00",
    checkout_from_time: "07:00",
    checkout_to_time: "11:00",
    internet_access_type: "wifi" as const,
    internet_access_coverage: "entire_property" as const,
    internet_access_cost: "0.00",
    parking_type: "on_site" as const,
    parking_reservation: "not_needed" as const,
    parking_is_private: true,
    pets_policy: "not_allowed" as const,
    pets_non_refundable_fee: null,
    pets_refundable_deposit: null,
    smoking_policy: "no_smoking" as const,
    max_count_of_guests: 4,
    infant_max_age: 2,
    children_max_age: 12,
    ...overrides,
  };
}

describe("Channex Property pre-flight schemas & provisioning", () => {
  it("accepts all 11 allowed hotel/hostel property types and hard-blocks all vacation-rental types with 422 (0 fetches)", async () => {
    for (const allowedType of CHANNEX_ALLOWED_PROPERTY_TYPES) {
      const parsed = validateChannexProperty(
        validPropertyInput({ property_type: allowedType }),
      );
      expect(parsed.property_type).toBe(allowedType);
    }

    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: { id: "prop-never" } }),
    );
    const client = createTestClient(mockFetch);

    for (const blockedType of CHANNEX_BLOCKED_PROPERTY_TYPES) {
      await expect(
        createChannexProperty(
          client,
          validPropertyInput({
            property_type: blockedType as ChannexPropertyInput["property_type"],
          }),
        ),
      ).rejects.toThrow(ValidationError);
    }

    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("enforces contact/location/price bounds and sanitizes title via ChannexSafeTitleSchema", async () => {
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: { id: "prop-1" } }),
    );
    const client = createTestClient(mockFetch);

    // Invalid email, phone > 32, bad timezone, min_price > max_price, bad coordinates
    await expect(
      createChannexProperty(client, validPropertyInput({ email: "not-email" })),
    ).rejects.toThrow(ValidationError);

    await expect(
      createChannexProperty(
        client,
        validPropertyInput({ phone: "1".repeat(33) }),
      ),
    ).rejects.toThrow(ValidationError);

    await expect(
      createChannexProperty(client, validPropertyInput({ timezone: "IST" })),
    ).rejects.toThrow(ValidationError);

    await expect(
      createChannexProperty(
        client,
        validPropertyInput({ latitude: "12.123456789" }), // 12 chars > 11
      ),
    ).rejects.toThrow(ValidationError);

    await expect(
      createChannexProperty(client, validPropertyInput({ longitude: "181.0" })),
    ).rejects.toThrow(ValidationError);

    await expect(
      createChannexProperty(
        client,
        validPropertyInput({ min_price: "5000.00", max_price: "1000.00" }),
      ),
    ).rejects.toThrow(ValidationError);

    await expect(
      createChannexProperty(
        client,
        validPropertyInput({ title: "<script>alert(1)</script> -- ;" }),
      ),
    ).rejects.toThrow(ValidationError);

    expect(mockFetch).toHaveBeenCalledTimes(0);

    // Locked settings schema rejects modification/cancellation auto-update = true
    expect(() =>
      ChannexLockedPropertySettingsSchema.parse({
        ...CHANNEX_LOCKED_PROPERTY_SETTINGS,
        allow_availability_autoupdate_on_modification: true,
      }),
    ).toThrow();
    expect(() =>
      ChannexLockedPropertySettingsSchema.parse({
        ...CHANNEX_LOCKED_PROPERTY_SETTINGS,
        allow_availability_autoupdate_on_cancellation: true,
      }),
    ).toThrow();
  });

  it("attaches shared defaultGroupId on POST only, omits group_id on PUT, and forces locked settings on both", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const mockFetch = vi.fn<FetchLike>(async (input, init) => {
      const parsedBody =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: parsedBody,
      });
      return jsonResponse({ data: { id: "chx-prop-101" } }, 200);
    });
    const client = createTestClient(mockFetch);

    const created = await createChannexProperty(
      client,
      validPropertyInput({
        title: "  <script>x</script>Grand {{x}} Hotel -- ; ",
      }),
    );

    expect(created.id).toBe("chx-prop-101");
    expect(created.payload.title).toBe("Grand Hotel");
    expect(created.payload.group_id).toBe(VALID_GROUP_ID);
    expect(created.payload.settings).toEqual({
      allow_availability_autoupdate_on_confirmation: true,
      allow_availability_autoupdate_on_modification: false,
      allow_availability_autoupdate_on_cancellation: false,
      min_stay_type: "both",
      state_length: 365,
      cut_off_time: null,
      cut_off_days: null,
      max_day_advance: null,
      min_price: "500.00",
      max_price: "50000.00",
    });

    const updated = await updateChannexProperty(
      client,
      "chx-prop-101",
      validPropertyInput({ title: "Grand Hotel Updated" }),
    );
    expect(updated.id).toBe("chx-prop-101");
    expect("group_id" in updated.payload).toBe(false);
    expect(
      updated.payload.settings.allow_availability_autoupdate_on_modification,
    ).toBe(false);
    expect(
      updated.payload.settings.allow_availability_autoupdate_on_cancellation,
    ).toBe(false);

    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("https://staging.channex.io/api/v1/properties");
    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.url).toBe(
      "https://staging.channex.io/api/v1/properties/chx-prop-101",
    );
    const putPropertyBody = (
      calls[1]?.body as { property?: Record<string, unknown> } | undefined
    )?.property;
    expect(putPropertyBody?.group_id).toBeUndefined();
  });

  it("lists property options and handles safe delete without default force=true (422 -> 409 ConflictError)", async () => {
    const mockFetch = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      if (init?.method === "GET") {
        return jsonResponse({
          data: [
            {
              id: "prop-1",
              type: "property",
              attributes: { id: "prop-1", title: "Grand Hotel" },
            },
          ],
        });
      }
      if (url.endsWith("/api/v1/properties/prop-mapped")) {
        return jsonResponse(
          { errors: { title: "Property is mapped to channels" } },
          422,
        );
      }
      return jsonResponse({ meta: { message: "Success" } }, 200);
    });

    const client = createTestClient(mockFetch);
    const list = await listChannexPropertyOptions(client);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.id).toBe("prop-1");

    await expect(deleteChannexProperty(client, "prop-mapped")).rejects.toThrow(
      ConflictError,
    );

    // Must not have retried with ?force=true
    const deleteCalls = mockFetch.mock.calls.filter(
      ([, init]) => init?.method === "DELETE",
    );
    expect(deleteCalls).toHaveLength(1);
    expect(String(deleteCalls[0]?.[0])).not.toContain("force=true");

    await deleteChannexProperty(client, "prop-force", { force: true });
    expect(String(mockFetch.mock.calls.at(-1)?.[0])).toBe(
      "https://staging.channex.io/api/v1/properties/prop-force?force=true",
    );
  });
});

describe("Channex Hotel Policy OpenAPI 3.1.0 schema & immediate property back-link", () => {
  it("bans legacy checkin_time/checkout_time and enforces dependent internet/parking/pets/age rules with 0 fetches", async () => {
    const mockFetch = vi.fn<FetchLike>(async () => jsonResponse({}, 200));
    const client = createTestClient(mockFetch);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({ checkin_time: "14:00" }),
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({ checkout_time: "11:00" }),
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({ checkin_from_time: "24:00" }),
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({
          internet_access_type: "none",
          internet_access_coverage: "entire_property",
        }),
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({
          parking_type: "none",
          parking_reservation: "needed",
          parking_is_private: null,
        }),
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({
          parking_type: "none",
          parking_reservation: "not_available",
          parking_is_private: true,
        }),
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({
          pets_policy: "not_allowed",
          pets_non_refundable_fee: "500.00",
        }),
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexHotelPolicy(
        validHotelPolicyInput({
          infant_max_age: 6,
          children_max_age: 4,
        }),
      ),
    ).toThrow(ValidationError);

    await expect(
      createChannexHotelPolicy(
        client,
        validHotelPolicyInput({ max_count_of_guests: 0 }) as never,
      ),
    ).rejects.toThrow(ValidationError);

    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("POSTs hotel_policy then IMMEDIATELY back-links PUT /api/v1/properties/{id}", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const mockFetch = vi.fn<FetchLike>(async (input, init) => {
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url: String(input), method: init?.method ?? "GET", body });
      if (String(input).endsWith("/api/v1/hotel_policies")) {
        return jsonResponse({ data: { id: "pol-99" } }, 201);
      }
      return jsonResponse({ data: { id: "prop-1" } }, 200);
    });
    const client = createTestClient(mockFetch);

    const res = await createChannexHotelPolicy(client, validHotelPolicyInput());

    expect(res.id).toBe("pol-99");
    expect(res.propertyId).toBe("prop-1");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(
      "https://staging.channex.io/api/v1/hotel_policies",
    );
    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.url).toBe(
      "https://staging.channex.io/api/v1/properties/prop-1",
    );
    expect(calls[1]?.body).toEqual({
      property: { hotel_policy_id: "pol-99" },
    });

    await updateChannexHotelPolicy(client, "pol-99", validHotelPolicyInput(), {
      ensureBacklink: true,
    });
    expect(calls).toHaveLength(4);
    expect(calls[2]?.url).toBe(
      "https://staging.channex.io/api/v1/hotel_policies/pol-99",
    );
    expect(calls[3]?.url).toBe(
      "https://staging.channex.io/api/v1/properties/prop-1",
    );
  });
});

describe("Channex Taxes & Tax Sets schemas, detach-before-delete, and default lock", () => {
  it("enforces percent vs fixed currency/rate rules and bans deprecated applicable_after/before", async () => {
    const mockFetch = vi.fn<FetchLike>(async () => jsonResponse({}, 200));
    const client = createTestClient(mockFetch);

    // Valid percent tax
    const validPercent = validateChannexTax({
      property_id: "prop-1",
      title: "GST 12%",
      logic: "percent",
      type: "tax",
      rate: "12.00",
      currency: null,
      is_inclusive: false,
      level: 0,
      applicable_date_ranges: [{ after: "2026-01-01", before: "2026-12-31" }],
    });
    expect(validPercent.currency).toBeNull();

    // Percent tax with non-null currency -> 422
    expect(() =>
      validateChannexTax({
        property_id: "prop-1",
        title: "Bad Percent",
        logic: "percent",
        type: "tax",
        rate: "12.00",
        currency: "INR",
        is_inclusive: false,
        level: 0,
      }),
    ).toThrow(ValidationError);

    // Percent tax with rate 0 or > 100 -> 422
    expect(() =>
      validateChannexTax({
        property_id: "prop-1",
        title: "Zero Percent",
        logic: "percent",
        type: "tax",
        rate: "0",
        currency: null,
        is_inclusive: false,
        level: 0,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexTax({
        property_id: "prop-1",
        title: "Over 100 Percent",
        logic: "percent",
        type: "tax",
        rate: "100.01",
        currency: null,
        is_inclusive: false,
        level: 0,
      }),
    ).toThrow(ValidationError);

    // Fixed tax with null currency -> 422
    expect(() =>
      validateChannexTax({
        property_id: "prop-1",
        title: "City Tax",
        logic: "per_room_per_night",
        type: "city_tax",
        rate: "250.00",
        currency: null,
        is_inclusive: false,
        level: 1,
      }),
    ).toThrow(ValidationError);

    // Deprecated top-level applicable_after / applicable_before -> 422
    await expect(
      upsertChannexTax(client, {
        property_id: "prop-1",
        title: "Legacy Tax",
        logic: "percent",
        type: "tax",
        rate: "18.00",
        currency: null,
        is_inclusive: false,
        level: 0,
        applicable_after: "2026-01-01",
      } as ChannexTaxInput),
    ).rejects.toThrow(ValidationError);

    // PUT tax_set without taxes[] -> 422
    expect(() =>
      validateChannexTaxSetPut({
        title: "Default Taxes",
        currency: "INR",
      }),
    ).toThrow(ValidationError);

    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("detaches tax from all parent tax sets via PUT before calling DELETE /api/v1/taxes/{id}", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const mockFetch = vi.fn<FetchLike>(async (input, init) => {
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? "GET", url: String(input), body });
      return jsonResponse({ data: { id: "ok" } }, 200);
    });
    const client = createTestClient(mockFetch);

    const res = await deleteChannexTax(client, "tax-target", [
      {
        id: "set-1",
        title: "Main Set",
        currency: "INR",
        taxes: [
          { id: "tax-target", level: 0 },
          { id: "tax-keep", level: 1 },
        ],
      },
      {
        id: "set-unrelated",
        title: "Unrelated Set",
        currency: "INR",
        taxes: [{ id: "tax-other", level: 0 }],
      },
      {
        id: "set-2",
        title: "Secondary Set",
        currency: "INR",
        taxes: [{ id: "tax-target", level: 0 }],
      },
    ]);

    expect(res.deleted).toBe(true);
    expect(res.updatedTaxSetIds).toEqual(["set-1", "set-2"]);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.url).toBe(
      "https://staging.channex.io/api/v1/tax_sets/set-1",
    );
    expect(
      (calls[0]?.body as { tax_set?: { taxes?: unknown[] } } | undefined)
        ?.tax_set?.taxes,
    ).toEqual([{ id: "tax-keep", level: 1 }]);

    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.url).toBe(
      "https://staging.channex.io/api/v1/tax_sets/set-2",
    );
    expect(
      (calls[1]?.body as { tax_set?: { taxes?: unknown[] } } | undefined)
        ?.tax_set?.taxes,
    ).toEqual([]);

    expect(calls[2]?.method).toBe("DELETE");
    expect(calls[2]?.url).toBe(
      "https://staging.channex.io/api/v1/taxes/tax-target",
    );
  });

  it("blocks deleting the locked default Tax Set locally (0 fetches) and translates remote 422 to ConflictError (409)", async () => {
    const mockFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ errors: { title: "Cannot delete default tax set" } }, 422),
    );
    const client = createTestClient(mockFetch);

    await expect(
      deleteChannexTaxSet(client, "set-default", {
        defaultTaxSetId: "set-default",
      }),
    ).rejects.toThrow(ConflictError);
    expect(mockFetch).toHaveBeenCalledTimes(0);

    await expect(
      deleteChannexTaxSet(client, "set-remote-locked", {
        defaultTaxSetId: "set-other",
      }),
    ).rejects.toThrow(ConflictError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("upserts taxes and tax sets with explicit PUT requirement", async () => {
    const mockFetch = vi.fn<FetchLike>(async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/api/v1/taxes")) {
        return jsonResponse({ data: { id: "tax-1" } }, 201);
      }
      if (
        init?.method === "POST" &&
        String(input).endsWith("/api/v1/tax_sets")
      ) {
        return jsonResponse({ data: { id: "set-1" } }, 201);
      }
      return jsonResponse({ data: { id: "set-1" } }, 200);
    });
    const client = createTestClient(mockFetch);

    const tax = await upsertChannexTax(client, {
      property_id: "prop-1",
      title: "GST 12%",
      logic: "percent",
      type: "tax",
      rate: "12.00",
      currency: null,
      is_inclusive: false,
      level: 0,
    });
    expect(tax.id).toBe("tax-1");

    const taxSet = await upsertChannexTaxSet(client, {
      property_id: "prop-1",
      title: "India GST Set",
      currency: "INR",
      taxes: [{ id: "tax-1", level: 0 }],
    });
    expect(taxSet.id).toBe("set-1");

    const putInput: ChannexTaxSetPutInput = {
      title: "India GST Set Renamed",
      currency: "INR",
      taxes: [{ id: "tax-1", level: 0 }],
    };
    const updatedSet = await updateChannexTaxSet(client, "set-1", putInput);
    expect(updatedSet.id).toBe("set-1");
  });
});

describe("Channex Room Type schema, dorm rules, codes.pms, and safe delete", () => {
  it("enforces dorm capacity >= 1 and occ_adults === 1, and default_occupancy <= occ_adults", async () => {
    const mockFetch = vi.fn<FetchLike>(async () => jsonResponse({}, 200));
    const client = createTestClient(mockFetch);

    expect(() =>
      validateChannexRoomType({
        property_id: "prop-1",
        title: "6-Bed Mixed Dorm",
        room_kind: "dorm",
        count_of_rooms: 6,
        occ_adults: 1,
        occ_children: 0,
        occ_infants: 0,
        capacity: null,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexRoomType({
        property_id: "prop-1",
        title: "6-Bed Mixed Dorm",
        room_kind: "dorm",
        count_of_rooms: 6,
        occ_adults: 2,
        occ_children: 0,
        occ_infants: 0,
        capacity: 6,
      }),
    ).toThrow(ValidationError);

    await expect(
      upsertChannexRoomType(client, {
        property_id: "prop-1",
        title: "Deluxe Room",
        room_kind: "room",
        count_of_rooms: 5,
        occ_adults: 2,
        occ_children: 1,
        occ_infants: 0,
        default_occupancy: 3,
      }),
    ).rejects.toThrow(ValidationError);

    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("sends codes.pms on upsert, lists options with property filter, and maps delete 422 -> 409 without retrying force=true", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const mockFetch = vi.fn<FetchLike>(async (input, init) => {
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? "GET", url: String(input), body });
      if (init?.method === "DELETE") {
        return jsonResponse(
          { errors: { title: "Room type mapped to Booking.com" } },
          422,
        );
      }
      if (init?.method === "GET") {
        return jsonResponse({
          data: [{ id: "rt-1", attributes: { title: "6-Bed Dorm" } }],
        });
      }
      return jsonResponse({ data: { id: "rt-1" } }, 201);
    });
    const client = createTestClient(mockFetch);

    const dormInput: ChannexRoomTypeInput = {
      property_id: "prop-1",
      title: "6-Bed Female Dorm",
      room_kind: "dorm",
      count_of_rooms: 6,
      occ_adults: 1,
      occ_children: 0,
      occ_infants: 0,
      capacity: 6,
      dorm_gender: "FEMALE",
      pmsRoomTypeId: "pms-rt-dorm-1",
    };

    const created = await upsertChannexRoomType(client, dormInput);
    expect(created.id).toBe("rt-1");
    expect(created.payload.codes).toEqual({ pms: "pms-rt-dorm-1" });
    expect("dorm_gender" in created.payload).toBe(false);

    const opts = await listChannexRoomTypeOptions(client, "prop-1");
    expect(opts.items).toHaveLength(1);
    expect(calls[1]?.url).toBe(
      "https://staging.channex.io/api/v1/room_types/options?filter[property_id]=prop-1",
    );

    await expect(deleteChannexRoomType(client, "rt-1")).rejects.toThrow(
      ConflictError,
    );
    const deleteCalls = calls.filter((c) => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.url).toBe(
      "https://staging.channex.io/api/v1/room_types/rt-1",
    );
  });
});

describe("Channex Rate Plan schema, immutability guard, and safe delete", () => {
  const baseRatePlan: ChannexRatePlanInput = {
    title: "Best Available Rate",
    property_id: "prop-1",
    room_type_id: "rt-1",
    sell_mode: "per_person",
    rate_mode: "manual",
    currency: "INR",
    options: [
      { occupancy: 1, is_primary: false, rate: "2500.00" },
      { occupancy: 2, is_primary: true, rate: "3500.00" },
    ],
  };

  it("enforces occupancy <= occ_adults, unique occupancies, single is_primary, parent_rate_plan_id, and decrease_by_percent < 100", () => {
    // Valid
    const ok = validateChannexRatePlan(baseRatePlan, { occAdults: 2 });
    expect(ok.options).toHaveLength(2);

    // Exceeds occAdults
    expect(() =>
      validateChannexRatePlan(baseRatePlan, { occAdults: 1 }),
    ).toThrow(ValidationError);

    // Duplicate occupancy
    expect(() =>
      validateChannexRatePlan({
        ...baseRatePlan,
        options: [
          { occupancy: 2, is_primary: true },
          { occupancy: 2, is_primary: false },
        ],
      }),
    ).toThrow(ValidationError);

    // Zero or two primary options
    expect(() =>
      validateChannexRatePlan({
        ...baseRatePlan,
        options: [
          { occupancy: 1, is_primary: false },
          { occupancy: 2, is_primary: false },
        ],
      }),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexRatePlan({
        ...baseRatePlan,
        options: [
          { occupancy: 1, is_primary: true },
          { occupancy: 2, is_primary: true },
        ],
      }),
    ).toThrow(ValidationError);

    // Derived without parent_rate_plan_id
    expect(() =>
      validateChannexRatePlan({
        ...baseRatePlan,
        rate_mode: "derived",
      }),
    ).toThrow(ValidationError);

    // decrease_by_percent >= 100 rejected in both tuple and object forms
    expect(() =>
      validateChannexRatePlan({
        ...baseRatePlan,
        rate_mode: "derived",
        parent_rate_plan_id: "rp-parent",
        options: [
          {
            occupancy: 2,
            is_primary: true,
            derived_option: { rate: [["decrease_by_percent", "100"]] },
          },
        ],
      }),
    ).toThrow(ValidationError);

    expect(() =>
      validateChannexRatePlan({
        ...baseRatePlan,
        rate_mode: "derived",
        parent_rate_plan_id: "rp-parent",
        options: [
          {
            occupancy: 2,
            is_primary: true,
            derived_option: { decrease_by_percent: 100 },
          },
        ],
      }),
    ).toThrow(ValidationError);

    // decrease_by_percent = 99.5 allowed
    const validDerived = validateChannexRatePlan({
      ...baseRatePlan,
      rate_mode: "derived",
      parent_rate_plan_id: "rp-parent",
      options: [
        {
          occupancy: 2,
          is_primary: true,
          derived_option: { rate: [["decrease_by_percent", "99.5"]] },
        },
      ],
    });
    expect(validDerived.parent_rate_plan_id).toBe("rp-parent");
  });

  it("blocks mutating immutable fields on PUT with 0 fetches and allows safe mutable updates", async () => {
    const mockFetch = vi.fn<FetchLike>(async (_input, init) => {
      if (init?.method === "DELETE") {
        return jsonResponse(
          { errors: { title: "Rate plan mapped to OTA" } },
          422,
        );
      }
      if (init?.method === "GET") {
        return jsonResponse({
          data: [{ id: "rp-1", attributes: { title: "BAR" } }],
        });
      }
      return jsonResponse({ data: { id: "rp-1" } }, 200);
    });
    const client = createTestClient(mockFetch);

    const existing = {
      id: "rp-1",
      immutableSnapshot: {
        property_id: "prop-1",
        room_type_id: "rt-1",
        sell_mode: "per_person" as const,
        currency: "INR",
        options: [{ occupancy: 1 }, { occupancy: 2 }],
      },
      occAdults: 3,
    };

    // Mutate sell_mode -> 422, 0 fetches
    await expect(
      upsertChannexRatePlan(
        client,
        { ...baseRatePlan, sell_mode: "per_room" },
        existing,
      ),
    ).rejects.toThrow(ValidationError);

    // Mutate currency -> 422, 0 fetches
    await expect(
      upsertChannexRatePlan(
        client,
        { ...baseRatePlan, currency: "USD" },
        existing,
      ),
    ).rejects.toThrow(ValidationError);

    // Mutate options[] count/slots -> 422, 0 fetches
    await expect(
      upsertChannexRatePlan(
        client,
        {
          ...baseRatePlan,
          options: [
            { occupancy: 1, is_primary: false },
            { occupancy: 3, is_primary: true },
          ],
        },
        existing,
      ),
    ).rejects.toThrow(ValidationError);

    expect(mockFetch).toHaveBeenCalledTimes(0);

    // Direct guard allows mutable title/rate changes
    expect(() =>
      validateRatePlanUpdateImmutability(existing.immutableSnapshot, {
        ...existing.immutableSnapshot,
        options: [{ occupancy: 2 }, { occupancy: 1 }],
      }),
    ).not.toThrow();

    // Valid PUT succeeds
    const updated = await upsertChannexRatePlan(
      client,
      { ...baseRatePlan, title: "BAR Summer" },
      existing,
    );
    expect(updated.id).toBe("rp-1");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Options list + safe delete
    const opts = await listChannexRatePlanOptions(client, "prop-1");
    expect(opts.items).toHaveLength(1);

    await expect(deleteChannexRatePlan(client, "rp-1")).rejects.toThrow(
      ConflictError,
    );
    const deleteCalls = mockFetch.mock.calls.filter(
      ([, init]) => init?.method === "DELETE",
    );
    expect(deleteCalls).toHaveLength(1);
    expect(String(deleteCalls[0]?.[0])).not.toContain("force=true");
  });
});

describe("Canonical sync hash & syncEntityToChannex idempotency gate", () => {
  it("produces identical SHA-256 hashes regardless of nested key order, preserves array order, and rejects raw BigInt", () => {
    const hashA = computeChannexSyncHash({
      b: 2,
      a: { y: "two", x: "one", nested: [{ z: 1, a: 2 }] },
      undef: undefined,
    });
    const hashB = computeChannexSyncHash({
      a: { nested: [{ a: 2, z: 1 }], x: "one", y: "two" },
      b: 2,
    });
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);

    const arrOrder1 = computeChannexSyncHash({ items: [1, 2, 3] });
    const arrOrder2 = computeChannexSyncHash({ items: [1, 3, 2] });
    expect(arrOrder1).not.toBe(arrOrder2);

    expect(() => computeChannexSyncHash({ amountPaise: 50000n })).toThrow(
      ValidationError,
    );
  });

  it("skips HTTP fetch on second call with unchanged payload (0 fetches on run 2) and updates when changed", async () => {
    const mockFetch = vi.fn<FetchLike>(async (_input, init) => {
      if (init?.method === "POST") {
        return jsonResponse({ data: { id: "prop-sync-1" } }, 201);
      }
      return jsonResponse({ data: { id: "prop-sync-1" } }, 200);
    });
    const client = createTestClient(mockFetch);

    const payload1 = { title: "Hotel One", settings: { a: 1, b: 2 } };

    // Run 1: Create
    const run1 = await syncEntityToChannex({
      existingId: null,
      existingSyncHash: null,
      payload: payload1,
      create: async (p) => {
        const res = await client.post<{ data: { id: string } }>(
          "/api/v1/properties",
          p,
        );
        return { id: res.data.data.id, response: res };
      },
      update: async (id, p) => {
        const res = await client.put(`/api/v1/properties/${id}`, p);
        return { id, response: res };
      },
    });
    expect(run1.action).toBe("created");
    expect(run1.skipped).toBe(false);
    expect(run1.id).toBe("prop-sync-1");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Run 2: Same logical payload (different key order) -> 0 fetches!
    const run2 = await syncEntityToChannex({
      existingId: run1.id,
      existingSyncHash: run1.syncHash,
      payload: { settings: { b: 2, a: 1 }, title: "Hotel One" },
      create: async () => {
        throw new Error("should not create");
      },
      update: async () => {
        throw new Error("should not update");
      },
    });
    expect(run2.action).toBe("skipped");
    expect(run2.skipped).toBe(true);
    expect(run2.id).toBe("prop-sync-1");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Run 3: Payload changed -> PUT runs!
    const run3 = await syncEntityToChannex({
      existingId: run2.id,
      existingSyncHash: run2.syncHash,
      payload: { title: "Hotel One Renamed", settings: { a: 1, b: 2 } },
      create: async () => {
        throw new Error("should not create");
      },
      update: async (id, p) => {
        const res = await client.put(`/api/v1/properties/${id}`, p);
        return { id, response: res };
      },
    });
    expect(run3.action).toBe("updated");
    expect(run3.skipped).toBe(false);
    expect(run3.syncHash).not.toBe(run2.syncHash);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
