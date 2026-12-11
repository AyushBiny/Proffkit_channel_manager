import {
  type ChannexAvailabilityUpdate,
  type ChannexRestrictionUpdate,
  chunkAriValues,
  compressAvailabilityRanges,
  compressRestrictionRanges,
  createChannexConfig,
  createChannexHttpClient,
  createChannexProperty,
  deleteChannexProperty,
  pushChannexAvailability,
  pushChannexRestrictions,
  upsertChannexRatePlan,
  upsertChannexRoomType,
  verifyAriReadback,
} from "../packages/channex-client/dist/index.js";

const HORIZON_DAYS = 365;
const READBACK_SAMPLE_DAYS = 7;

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

function formatUtcIsoDate(dayOffsetFromTomorrow: number): string {
  const now = new Date();
  const baseUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1 + dayOffsetFromTomorrow,
  );
  return new Date(baseUtcMs).toISOString().slice(0, 10);
}

function getUtcDayOfWeek(isoDate: string): number {
  const parts = isoDate.split("-");
  return new Date(
    Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])),
  ).getUTCDay();
}

async function runAriStagingSmoke(): Promise<void> {
  const appEnv = readOptionalEnv("APP_ENV");
  if (appEnv !== "staging") {
    throw new Error(
      `Refusing to run ARI smoke script outside staging (expected APP_ENV="staging", got "${appEnv ?? ""}")`,
    );
  }

  const baseUrl =
    readOptionalEnv("CHANNEX_BASE_URL") ?? "https://staging.channex.io";
  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl,
    apiKey: requireEnv("CHANNEX_API_KEY"),
    defaultGroupId: requireEnv("PROFFKIT_DEFAULT_CHANNEX_GROUP_ID"),
  });
  const client = createChannexHttpClient(config, { routeErrors: true });

  let createdPropertyId: string | null = null;
  try {
    const property = await createChannexProperty(client, {
      title: `Proffkit ARI Staging Hostel ${Date.now()}`,
      property_type: "hostel",
      currency: "INR",
      email: "ari-smoke@proffkit.com",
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

    const dorm = await upsertChannexRoomType(client, {
      property_id: createdPropertyId,
      pmsRoomTypeId: "pms-smoke-dorm-8f",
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

    const ratePlan = await upsertChannexRatePlan(
      client,
      {
        title: "Dorm Bed Standard BAR",
        property_id: createdPropertyId,
        room_type_id: dorm.id,
        sell_mode: "per_room",
        rate_mode: "manual",
        currency: "INR",
        options: [{ occupancy: 1, is_primary: true, rate: "799.00" }],
      },
      null,
      { occAdults: 1 },
    );

    const dailyAvailability: ChannexAvailabilityUpdate[] = [];
    const dailyRestrictions: ChannexRestrictionUpdate[] = [];

    for (let dayOffset = 0; dayOffset < HORIZON_DAYS; dayOffset += 1) {
      const date = formatUtcIsoDate(dayOffset);
      const dow = getUtcDayOfWeek(date);
      const isWeekend = dow === 5 || dow === 6;

      dailyAvailability.push({
        property_id: createdPropertyId,
        room_type_id: dorm.id,
        date,
        availability: 8,
      });

      dailyRestrictions.push({
        property_id: createdPropertyId,
        rate_plan_id: ratePlan.id,
        date,
        rate: isWeekend ? "999.00" : "799.00",
        stop_sell: false,
        min_stay_arrival: 1,
      });
    }

    const compressedAvailability =
      compressAvailabilityRanges(dailyAvailability);
    const compressedRestrictions = compressRestrictionRanges(dailyRestrictions);

    const availabilityChunks = chunkAriValues(compressedAvailability);
    const restrictionChunks = chunkAriValues(compressedRestrictions);

    for (const chunk of availabilityChunks) {
      const res = await pushChannexAvailability(client, chunk);
      if (res.status !== "SUCCEEDED") {
        throw new Error(
          `Availability push returned ${res.status}: ${JSON.stringify(res.warnings)}`,
        );
      }
    }

    for (const chunk of restrictionChunks) {
      const res = await pushChannexRestrictions(client, chunk);
      if (res.status !== "SUCCEEDED") {
        throw new Error(
          `Restrictions push returned ${res.status}: ${JSON.stringify(res.warnings)}`,
        );
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 2_000));

    const dateFrom = formatUtcIsoDate(0);
    const dateTo = formatUtcIsoDate(READBACK_SAMPLE_DAYS - 1);
    const readback = await verifyAriReadback(client, {
      propertyId: createdPropertyId,
      dateFrom,
      dateTo,
      availability: dailyAvailability
        .slice(0, READBACK_SAMPLE_DAYS)
        .map((item) => ({
          roomTypeId: dorm.id,
          date: item.date ?? dateFrom,
          availability: item.availability,
        })),
      restrictions: dailyRestrictions
        .slice(0, READBACK_SAMPLE_DAYS)
        .map((item) => ({
          ratePlanId: ratePlan.id,
          date: item.date ?? dateFrom,
          ...(item.rate !== undefined ? { rate: item.rate } : {}),
          ...(item.stop_sell !== undefined
            ? { stop_sell: item.stop_sell }
            : {}),
          ...(item.min_stay_arrival !== undefined
            ? { min_stay_arrival: item.min_stay_arrival }
            : {}),
        })),
    });

    if (readback.status !== "SYNCED") {
      throw new Error(
        `ARI readback verification failed with status=${readback.status}: ${JSON.stringify(readback.mismatches)}`,
      );
    }

    process.stdout.write(
      `ARI Staging smoke PASSED for property=${createdPropertyId}, dorm=${dorm.id}, ratePlan=${ratePlan.id} (compressed avail=${compressedAvailability.length}, restr=${compressedRestrictions.length}, readback=SYNCED)\n`,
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

runAriStagingSmoke().catch((err: unknown) => {
  process.stderr.write(
    `ARI Staging smoke FAILED: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
