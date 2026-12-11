import {
  createChannexConfig,
  createChannexHotelPolicy,
  createChannexHttpClient,
  createChannexProperty,
  deleteChannexProperty,
  listChannexPropertyOptions,
  listChannexRatePlanOptions,
  listChannexRoomTypeOptions,
  upsertChannexRatePlan,
  upsertChannexRoomType,
  upsertChannexTax,
  upsertChannexTaxSet,
} from "../packages/channex-client/dist/index.js";

function readOptionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function requireEnv(name: string): string {
  const value = readOptionalEnv(name);
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

async function runStagingSmoke(): Promise<void> {
  const appEnv = readOptionalEnv("APP_ENV");
  if (appEnv !== "staging") {
    throw new Error(
      `Refusing to run smoke script outside staging (expected APP_ENV="staging", got "${appEnv ?? ""}")`,
    );
  }

  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl:
      readOptionalEnv("CHANNEX_BASE_URL") ?? "https://staging.channex.io",
    apiKey: requireEnv("CHANNEX_API_KEY"),
    defaultGroupId: requireEnv("PROFFKIT_DEFAULT_CHANNEX_GROUP_ID"),
  });
  const client = createChannexHttpClient(config);

  let createdPropertyId: string | null = null;
  try {
    const property = await createChannexProperty(client, {
      title: `Proffkit Staging Demo Hostel ${Date.now()}`,
      property_type: "hostel",
      currency: "INR",
      email: "staging-smoke@proffkit.com",
      phone: "+91-9876543210",
      address: "100 Indiranagar Main Rd",
      city: "Bengaluru",
      state: "Karnataka",
      zip_code: "560038",
      country: "IN",
      timezone: "Asia/Kolkata",
      latitude: "12.9784",
      longitude: "77.6408",
      min_price: "300.00",
      max_price: "25000.00",
    });
    createdPropertyId = property.id;

    await createChannexHotelPolicy(client, {
      property_id: createdPropertyId,
      title: "Staging Hostel Policy",
      currency: "INR",
      checkin_from_time: "13:00",
      checkin_to_time: "22:00",
      checkout_from_time: "06:00",
      checkout_to_time: "11:00",
      internet_access_type: "wifi",
      internet_access_coverage: "entire_property",
      internet_access_cost: "0.00",
      parking_type: "none",
      parking_reservation: "not_available",
      parking_is_private: null,
      pets_policy: "not_allowed",
      smoking_policy: "no_smoking",
      max_count_of_guests: 8,
      infant_max_age: 2,
      children_max_age: 12,
    });

    const gstTax = await upsertChannexTax(client, {
      property_id: createdPropertyId,
      title: "GST 12 Percent",
      logic: "percent",
      type: "tax",
      rate: "12.00",
      currency: null,
      is_inclusive: false,
      level: 0,
    });

    const taxSet = await upsertChannexTaxSet(client, {
      property_id: createdPropertyId,
      title: "Standard India GST Set",
      currency: "INR",
      taxes: [{ id: gstTax.id, level: 0 }],
    });

    const dorm = await upsertChannexRoomType(client, {
      property_id: createdPropertyId,
      pmsRoomTypeId: "pms-dorm-8f",
      title: "8-Bed Female Dorm",
      room_kind: "dorm",
      capacity: 8,
      count_of_rooms: 8,
      occ_adults: 1,
      occ_children: 0,
      occ_infants: 0,
      default_occupancy: 1,
      dorm_gender: "FEMALE",
    });

    const basePlan = await upsertChannexRatePlan(
      client,
      {
        title: "Dorm Bed Only",
        property_id: createdPropertyId,
        room_type_id: dorm.id,
        sell_mode: "per_room",
        rate_mode: "manual",
        currency: "INR",
        tax_set_id: taxSet.id,
        options: [{ occupancy: 1, is_primary: true, rate: "799.00" }],
      },
      null,
      { occAdults: 1 },
    );

    const breakfastPlan = await upsertChannexRatePlan(
      client,
      {
        title: "Dorm Bed With Breakfast",
        property_id: createdPropertyId,
        room_type_id: dorm.id,
        sell_mode: "per_room",
        rate_mode: "derived",
        parent_rate_plan_id: basePlan.id,
        currency: "INR",
        tax_set_id: taxSet.id,
        options: [
          {
            occupancy: 1,
            is_primary: true,
            derived_option: { rate: [["increase_by_amount", "200.00"]] },
          },
        ],
      },
      null,
      { occAdults: 1 },
    );

    const [props, rooms, plans] = await Promise.all([
      listChannexPropertyOptions(client),
      listChannexRoomTypeOptions(client, createdPropertyId),
      listChannexRatePlanOptions(client, createdPropertyId),
    ]);

    const foundProp = props.items.some((p) => p.id === createdPropertyId);
    const foundDorm = rooms.items.some((r) => r.id === dorm.id);
    const foundBase = plans.items.some((rp) => rp.id === basePlan.id);
    const foundDerived = plans.items.some((rp) => rp.id === breakfastPlan.id);

    if (!foundProp || !foundDorm || !foundBase || !foundDerived) {
      throw new Error(
        `Staging readback verification failed (prop=${foundProp}, dorm=${foundDorm}, base=${foundBase}, derived=${foundDerived})`,
      );
    }

    process.stdout.write(
      `Staging smoke PASSED for property=${createdPropertyId}, dorm=${dorm.id}, plans=[${basePlan.id}, ${breakfastPlan.id}]\n`,
    );
  } finally {
    if (createdPropertyId !== null) {
      await deleteChannexProperty(client, createdPropertyId, { force: true });
      process.stdout.write(
        `Cleaned up staging demo property=${createdPropertyId}\n`,
      );
    }
  }
}

runStagingSmoke().catch((err: unknown) => {
  process.stderr.write(
    `Staging smoke FAILED: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
