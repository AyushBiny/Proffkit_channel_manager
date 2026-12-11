import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ChannexHotelPolicyInput,
  type ChannexPropertyInput,
  type ChannexRatePlanInput,
  type ChannexRoomTypeInput,
  type ChannexTaxInput,
  createChannexConfig,
  createChannexHotelPolicy,
  createChannexHttpClient,
  createChannexProperty,
  updateChannexProperty,
  updateChannexTaxSet,
  upsertChannexRatePlan,
  upsertChannexRoomType,
  upsertChannexTax,
} from "../../packages/channex-client/dist/index.js";
import { ValidationError } from "../../packages/core/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SHARED_DEFAULT_GROUP_ID = "11111111-2222-4333-8444-555555555555";

interface RecordedFetchCall {
  url: string;
  method: string;
  body: unknown;
}

function createRecordingClient(
  responder?: (
    url: string,
    method: string,
    body: unknown,
    callIndex: number,
  ) => Response,
) {
  const calls: RecordedFetchCall[] = [];
  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "mock_staging_key_gate9",
    defaultGroupId: SHARED_DEFAULT_GROUP_ID,
  });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const parsedBody =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    const callIndex = calls.length;
    calls.push({ url, method, body: parsedBody });

    if (responder !== undefined) {
      return responder(url, method, parsedBody, callIndex);
    }

    return new Response(
      JSON.stringify({ data: { id: `chx-id-${callIndex + 1}` } }),
      {
        status: 201,
        headers: { "Content-Type": "application/json" },
      },
    );
  };

  return {
    client: createChannexHttpClient(config, mockFetch),
    calls,
  };
}

async function expectValidationError422Async(
  fn: () => Promise<unknown>,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ValidationError);
  if (caught instanceof ValidationError) {
    expect(caught.statusCode).toBe(422);
  }
}

function buildValidPropertyInput(
  overrides: Partial<ChannexPropertyInput> = {},
): ChannexPropertyInput {
  return {
    title: "Grand Proffkit Hotel",
    property_type: "hotel",
    currency: "INR",
    email: "ops@grandproffkit.in",
    phone: "+91-9876543210",
    address: "42 MG Road",
    city: "Bengaluru",
    state: "Karnataka",
    zip_code: "560001",
    country: "IN",
    timezone: "Asia/Kolkata",
    latitude: "12.9715987",
    longitude: "77.5945627",
    ...overrides,
  };
}

function buildValidPolicyInput(
  overrides: Partial<ChannexHotelPolicyInput> = {},
): ChannexHotelPolicyInput & { property_id: string } {
  return {
    property_id: "prop-001",
    title: "Standard Proffkit Policy",
    currency: "INR",
    checkin_from_time: "14:00",
    checkin_to_time: "23:00",
    checkout_from_time: "06:00",
    checkout_to_time: "11:00",
    internet_access_type: "wifi",
    internet_access_coverage: "entire_property",
    internet_access_cost: null,
    parking_type: "on_site",
    parking_reservation: "not_needed",
    parking_is_private: true,
    pets_policy: "not_allowed",
    pets_non_refundable_fee: null,
    pets_refundable_deposit: null,
    smoking_policy: "no_smoking",
    max_count_of_guests: 4,
    infant_max_age: 2,
    children_max_age: 12,
    ...overrides,
  };
}

function buildValidRatePlanInput(
  overrides: Partial<ChannexRatePlanInput> = {},
): ChannexRatePlanInput {
  return {
    title: "Best Available Rate",
    property_id: "prop-001",
    room_type_id: "rt-001",
    sell_mode: "per_room",
    rate_mode: "manual",
    currency: "INR",
    options: [
      { occupancy: 2, is_primary: true, rate: "4500.00" },
      { occupancy: 3, is_primary: false, rate: "5500.00" },
    ],
    ...overrides,
  };
}

describe("Gate 9: Channex Provisioning Pre-Flight Shields & Locked Rules", () => {
  it("provisions 250 standalone hotels reusing the single PROFFKIT_DEFAULT_CHANNEX_GROUP_ID with 0 POST /groups calls", async () => {
    const { client, calls } = createRecordingClient();

    for (let i = 1; i <= 250; i += 1) {
      const res = await createChannexProperty(
        client,
        buildValidPropertyInput({ title: `Proffkit Standalone Hotel ${i}` }),
      );
      expect(res.payload.group_id).toBe(SHARED_DEFAULT_GROUP_ID);
    }

    expect(calls).toHaveLength(250);
    const groupCalls = calls.filter((c) => c.url.includes("/groups"));
    expect(groupCalls).toHaveLength(0);

    for (const call of calls) {
      expect(call.method).toBe("POST");
      expect(call.url).toBe("https://staging.channex.io/api/v1/properties");
      const wrapped = call.body as { property: { group_id?: string } };
      expect(wrapped.property.group_id).toBe(SHARED_DEFAULT_GROUP_ID);
    }

    // PUT strictly omits group_id
    const putRes = await updateChannexProperty(
      client,
      "chx-id-1",
      buildValidPropertyInput({ title: "Updated Standalone Hotel 1" }),
    );
    expect(putRes.payload.group_id).toBeUndefined();
    const lastBody = calls[calls.length - 1]?.body as {
      property: Record<string, unknown>;
    };
    expect(lastBody.property).not.toHaveProperty("group_id");
  });

  it("blocks vacation rental property types (homestay, villa, apartment, chalet) locally with 422 and 0 fetches", async () => {
    const { client, calls } = createRecordingClient();

    for (const blocked of [
      "homestay",
      "villa",
      "apartment",
      "chalet",
      "holiday_home",
      "camping",
    ]) {
      await expectValidationError422Async(() =>
        createChannexProperty(
          client,
          buildValidPropertyInput({
            property_type: blocked as ChannexPropertyInput["property_type"],
          }),
        ),
      );
    }

    expect(calls).toHaveLength(0);
  });

  it("allows hostel + dorm (capacity: 8, count_of_rooms: 16, occ_adults: 1) and rejects invalid dorms locally with 422 & 0 fetches", async () => {
    const { client, calls } = createRecordingClient();

    const hostelRes = await createChannexProperty(
      client,
      buildValidPropertyInput({
        title: "Backpacker Haven Hostel",
        property_type: "hostel",
      }),
    );
    expect(hostelRes.payload.property_type).toBe("hostel");

    const dormInput: ChannexRoomTypeInput = {
      property_id: hostelRes.id,
      title: "8-Bed Female Dorm",
      room_kind: "dorm",
      capacity: 8,
      count_of_rooms: 16,
      occ_adults: 1,
      occ_children: 0,
      occ_infants: 0,
      dorm_gender: "FEMALE",
      pmsRoomTypeId: "pms-dorm-f8",
    };

    const dormRes = await upsertChannexRoomType(client, dormInput);
    expect(dormRes.payload.room_kind).toBe("dorm");
    expect(dormRes.payload.capacity).toBe(8);
    expect(dormRes.payload.count_of_rooms).toBe(16);
    expect(dormRes.payload.occ_adults).toBe(1);
    expect(dormRes.payload.codes?.pms).toBe("pms-dorm-f8");
    expect(calls).toHaveLength(2);

    // Invalid dorms MUST fail with 0 additional fetches
    await expectValidationError422Async(() =>
      upsertChannexRoomType(client, {
        ...dormInput,
        occ_adults: 2,
      }),
    );

    await expectValidationError422Async(() =>
      upsertChannexRoomType(client, {
        ...dormInput,
        capacity: null,
      }),
    );

    expect(calls).toHaveLength(2);
  });

  it("forces locked Channex property settings and rejects unlocked overrides locally with 422 & 0 fetches", async () => {
    const { client, calls } = createRecordingClient();

    const res = await createChannexProperty(
      client,
      buildValidPropertyInput({ min_price: "500.00", max_price: "25000.00" }),
    );
    expect(res.payload.settings).toEqual({
      allow_availability_autoupdate_on_confirmation: true,
      allow_availability_autoupdate_on_modification: false,
      allow_availability_autoupdate_on_cancellation: false,
      min_stay_type: "both",
      state_length: 365,
      cut_off_time: null,
      cut_off_days: null,
      max_day_advance: null,
      min_price: "500.00",
      max_price: "25000.00",
    });
    expect(calls).toHaveLength(1);

    const unlockedOverrides: Array<Record<string, unknown>> = [
      { allow_availability_autoupdate_on_modification: true },
      { allow_availability_autoupdate_on_cancellation: true },
      { allow_availability_autoupdate_on_confirmation: false },
      { min_stay_type: "arrival" },
      { state_length: 180 },
      { cut_off_time: "18:00" },
      { max_day_advance: 90 },
    ];

    for (const override of unlockedOverrides) {
      await expectValidationError422Async(() =>
        createChannexProperty(
          client,
          buildValidPropertyInput({
            settings: {
              ...res.payload.settings,
              ...override,
            } as ChannexPropertyInput["settings"],
          }),
        ),
      );
    }

    expect(calls).toHaveLength(1);
  });

  it("enforces Hotel Policy OpenAPI 3.1.0 4-field HH:MM windows, dependent rules, and bans legacy checkin_time/checkout_time", async () => {
    const { client, calls } = createRecordingClient();

    // Valid policy succeeds (POST + PUT back-link = 2 calls)
    const okPolicy = await createChannexHotelPolicy(
      client,
      buildValidPolicyInput(),
    );
    expect(okPolicy.payload.checkin_from_time).toBe("14:00");
    expect(okPolicy.payload.checkout_to_time).toBe("11:00");
    expect(calls).toHaveLength(2);

    const invalidCases: Array<Record<string, unknown>> = [
      // Legacy 2-field keys banned
      { ...buildValidPolicyInput(), checkin_time: "14:00" },
      { ...buildValidPolicyInput(), checkout_time: "11:00" },
      // Invalid HH:MM format
      { ...buildValidPolicyInput(), checkin_from_time: "2:00 PM" },
      { ...buildValidPolicyInput(), checkout_to_time: "25:00" },
      // Dependent internet rule
      {
        ...buildValidPolicyInput(),
        internet_access_type: "none",
        internet_access_coverage: "entire_property",
      },
      {
        ...buildValidPolicyInput(),
        internet_access_type: "none",
        internet_access_coverage: null,
        internet_access_cost: "100.00",
      },
      // Dependent parking rules
      {
        ...buildValidPolicyInput(),
        parking_type: "none",
        parking_reservation: "needed",
        parking_is_private: null,
      },
      {
        ...buildValidPolicyInput(),
        parking_type: "none",
        parking_reservation: "not_available",
        parking_is_private: true,
      },
      // Dependent pets rules
      {
        ...buildValidPolicyInput(),
        pets_policy: "not_allowed",
        pets_non_refundable_fee: "500.00",
      },
      {
        ...buildValidPolicyInput(),
        pets_policy: "not_allowed",
        pets_refundable_deposit: "1000.00",
      },
      // Age consistency rule
      {
        ...buildValidPolicyInput(),
        infant_max_age: 10,
        children_max_age: 5,
      },
    ];

    for (const badInput of invalidCases) {
      await expectValidationError422Async(() =>
        createChannexHotelPolicy(
          client,
          badInput as ChannexHotelPolicyInput & { property_id: string },
        ),
      );
    }

    expect(calls).toHaveLength(2);
  });

  it("enforces Tax percent vs fixed currency rules and rejects deprecated applicable_after/applicable_before locally (422, 0 fetches)", async () => {
    const { client, calls } = createRecordingClient();

    const validPercentTax: ChannexTaxInput = {
      property_id: "prop-001",
      title: "GST 12%",
      logic: "percent",
      type: "tax",
      rate: "12.00",
      currency: null,
      is_inclusive: false,
      level: 0,
    };

    const validFixedTax: ChannexTaxInput = {
      property_id: "prop-001",
      title: "City Fee",
      logic: "per_room_per_night",
      type: "fee",
      rate: "250.00",
      currency: "INR",
      is_inclusive: false,
      level: 1,
    };

    await upsertChannexTax(client, validPercentTax);
    await upsertChannexTax(client, validFixedTax);
    expect(calls).toHaveLength(2);

    // Percent with non-null currency -> 422, 0 fetches
    await expectValidationError422Async(() =>
      upsertChannexTax(client, { ...validPercentTax, currency: "INR" }),
    );
    // Fixed with null currency -> 422, 0 fetches
    await expectValidationError422Async(() =>
      upsertChannexTax(client, { ...validFixedTax, currency: null }),
    );
    // Deprecated applicable_after / applicable_before -> 422, 0 fetches
    await expectValidationError422Async(() =>
      upsertChannexTax(client, {
        ...validPercentTax,
        applicable_after: "2026-01-01",
      }),
    );
    await expectValidationError422Async(() =>
      upsertChannexTax(client, {
        ...validPercentTax,
        applicable_before: "2026-12-31",
      }),
    );

    expect(calls).toHaveLength(2);
  });

  it("updateChannexTaxSet() without taxes[] fails both TypeScript compilation and runtime Zod validation (422, 0 fetches)", async () => {
    const { client, calls } = createRecordingClient();

    await expectValidationError422Async(() =>
      updateChannexTaxSet(client, "tax-set-1", {
        title: "Default INR Taxes",
        currency: "INR",
      } as unknown as Parameters<typeof updateChannexTaxSet>[2]),
    );
    expect(calls).toHaveLength(0);

    // Negative TypeScript compilation test proving `taxes` is strictly required at compile time
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpDir = path.join(
      REPO_ROOT,
      "tests",
      "verification",
      `.tmp-taxset-tsc-${suffix}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });
    const fixturePath = path.join(tmpDir, "missing-taxes.ts");
    const tsconfigPath = path.join(tmpDir, "tsconfig.json");
    const tscBin = path.join(
      REPO_ROOT,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );

    try {
      fs.writeFileSync(
        fixturePath,
        [
          'import { type ChannexHttpClient, updateChannexTaxSet } from "../../../packages/channex-client/dist/index.js";',
          "export function invalidPut(client: ChannexHttpClient) {",
          '  return updateChannexTaxSet(client, "ts-1", { title: "Missing Taxes", currency: "INR" });',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            extends: "../../../tsconfig.base.json",
            compilerOptions: { noEmit: true },
            include: ["./missing-taxes.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );

      const res = spawnSync(tscBin, ["--noEmit", "-p", tsconfigPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        shell: process.platform === "win32",
      });
      expect(res.status).not.toBe(0);
      expect(`${res.stdout ?? ""}\n${res.stderr ?? ""}`).toMatch(
        /TS2345|taxes/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks invalid Rate Plan occupancy (> occ_adults), immutable PUT mutations, and decrease_by_percent >= 100 locally (422, 0 fetches)", async () => {
    const { client, calls } = createRecordingClient();

    // occupancy: 4 on occ_adults: 3 -> 422, 0 fetches
    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({
          options: [
            { occupancy: 2, is_primary: true, rate: "4000.00" },
            { occupancy: 4, is_primary: false, rate: "5500.00" },
          ],
        }),
        null,
        { occAdults: 3 },
      ),
    );

    // decrease_by_percent: "100.00" -> 422, 0 fetches (both tuple and object forms)
    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({
          rate_mode: "derived",
          parent_rate_plan_id: "rp-parent-1",
          options: [
            {
              occupancy: 2,
              is_primary: true,
              derived_option: {
                rate: [["decrease_by_percent", "100.00"]],
              },
            },
          ],
        }),
      ),
    );

    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({
          rate_mode: "derived",
          parent_rate_plan_id: "rp-parent-1",
          options: [
            {
              occupancy: 2,
              is_primary: true,
              derived_option: {
                decrease_by_percent: "100.00",
              },
            },
          ],
        }),
      ),
    );

    // Immutable PUT mutations -> 422, 0 fetches
    const existingContext = {
      id: "rp-existing-1",
      occAdults: 3,
      immutableSnapshot: {
        property_id: "prop-001",
        room_type_id: "rt-001",
        sell_mode: "per_room" as const,
        currency: "INR",
        options: [{ occupancy: 2 }, { occupancy: 3 }],
      },
    };

    // Flip sell_mode
    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({ sell_mode: "per_person" }),
        existingContext,
      ),
    );
    // Flip currency
    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({ currency: "USD" }),
        existingContext,
      ),
    );
    // Flip property_id
    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({ property_id: "prop-999" }),
        existingContext,
      ),
    );
    // Flip room_type_id
    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({ room_type_id: "rt-999" }),
        existingContext,
      ),
    );
    // Alter options[] occupancy slots
    await expectValidationError422Async(() =>
      upsertChannexRatePlan(
        client,
        buildValidRatePlanInput({
          options: [{ occupancy: 2, is_primary: true, rate: "4500.00" }],
        }),
        existingContext,
      ),
    );

    expect(calls).toHaveLength(0);
  });

  it("verifies @proffkit/channex-client contains ZERO ioredis imports or dependencies", () => {
    const chxDir = path.join(REPO_ROOT, "packages", "channex-client");
    const pkg = JSON.parse(
      fs.readFileSync(path.join(chxDir, "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };

    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    };
    expect(allDeps).not.toHaveProperty("ioredis");

    const checkDir = (dir: string): void => {
      if (!fs.existsSync(dir)) {
        return;
      }
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") {
            checkDir(fullPath);
          }
        } else if (entry.isFile()) {
          const content = fs.readFileSync(fullPath, "utf8");
          expect(content, `${fullPath} must not reference ioredis`).not.toMatch(
            /\bioredis\b/,
          );
        }
      }
    };

    checkDir(path.join(chxDir, "src"));
    checkDir(path.join(chxDir, "dist"));
  });
});
