import { describe, expect, it } from "vitest";
import {
  computeChannexSyncHash,
  createChannexConfig,
  createChannexHotelPolicy,
  createChannexHttpClient,
  deleteChannexProperty,
  deleteChannexRatePlan,
  deleteChannexRoomType,
  deleteChannexTax,
  deleteChannexTaxSet,
  syncEntityToChannex,
  upsertChannexRoomType,
} from "../../packages/channex-client/dist/index.js";
import {
  ConflictError,
  ValidationError,
} from "../../packages/core/dist/index.js";

const DEFAULT_GROUP_ID = "11111111-2222-4333-8444-555555555555";

interface FetchRecord {
  url: string;
  method: string;
  body: unknown;
}

function createMockClient(
  handler: (req: FetchRecord, index: number) => Response,
) {
  const calls: FetchRecord[] = [];
  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "mock_staging_key_gate10",
    defaultGroupId: DEFAULT_GROUP_ID,
  });

  const mockFetch: typeof fetch = async (input, init) => {
    const req: FetchRecord = {
      url: String(input),
      method: init?.method ?? "GET",
      body:
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as unknown)
          : undefined,
    };
    const index = calls.length;
    calls.push(req);
    return handler(req, index);
  };

  return {
    client: createChannexHttpClient(config, mockFetch),
    calls,
  };
}

describe("Gate 10: Provision Clients, Canonical Sync Hash & Safe Delete Semantics", () => {
  it("computeChannexSyncHash() is invariant to deeply reordered object keys, sensitive to array order, and rejects raw bigint", () => {
    const payloadA = {
      title: "Deluxe Room",
      settings: {
        state_length: 365,
        min_stay_type: "both",
        allow_availability_autoupdate_on_modification: false,
      },
      options: [
        {
          occupancy: 2,
          is_primary: true,
          derived_option: {
            rate: [["decrease_by_percent", "10.00"]],
            meta: { b: 2, a: 1 },
          },
        },
        {
          occupancy: 3,
          is_primary: false,
          derived_option: {
            rate: [["increase_by_amount", "1000.00"]],
            meta: { d: 4, c: 3 },
          },
        },
      ],
      taxes: [
        { id: "tax-1", level: 0 },
        { id: "tax-2", level: 1 },
      ],
    };

    const payloadBReorderedKeys = {
      taxes: [
        { level: 0, id: "tax-1" },
        { level: 1, id: "tax-2" },
      ],
      options: [
        {
          derived_option: {
            meta: { a: 1, b: 2 },
            rate: [["decrease_by_percent", "10.00"]],
          },
          is_primary: true,
          occupancy: 2,
        },
        {
          derived_option: {
            meta: { c: 3, d: 4 },
            rate: [["increase_by_amount", "1000.00"]],
          },
          is_primary: false,
          occupancy: 3,
        },
      ],
      settings: {
        allow_availability_autoupdate_on_modification: false,
        min_stay_type: "both",
        state_length: 365,
      },
      title: "Deluxe Room",
    };

    const hashA = computeChannexSyncHash(payloadA);
    const hashB = computeChannexSyncHash(payloadBReorderedKeys);
    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);

    // Changing taxes[] array order MUST change the hash
    const reorderedTaxes = {
      ...payloadA,
      taxes: [
        { id: "tax-2", level: 1 },
        { id: "tax-1", level: 0 },
      ],
    };
    expect(computeChannexSyncHash(reorderedTaxes)).not.toBe(hashA);

    // Changing options[] array order MUST change the hash
    const reorderedOptions = {
      ...payloadA,
      options: [payloadA.options[1], payloadA.options[0]],
    };
    expect(computeChannexSyncHash(reorderedOptions)).not.toBe(hashA);

    // Raw bigint must throw 422 ValidationError
    let caught: unknown;
    try {
      computeChannexSyncHash({ amount: 350000n });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    if (caught instanceof ValidationError) {
      expect(caught.statusCode).toBe(422);
    }
  });

  it("syncEntityToChannex() skips all HTTP fetches on run 2 when payload hash is unchanged", async () => {
    const { client, calls } = createMockClient(() => {
      return new Response(JSON.stringify({ data: { id: "chx-rt-101" } }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });

    const roomPayload = {
      property_id: "chx-prop-1",
      title: "Deluxe King",
      room_kind: "room" as const,
      count_of_rooms: 12,
      occ_adults: 3,
      occ_children: 1,
      occ_infants: 1,
      pmsRoomTypeId: "pms-rt-king",
    };

    // Run 1: creates entity (1 fetch)
    const run1 = await syncEntityToChannex({
      existingId: null,
      existingSyncHash: null,
      payload: roomPayload,
      create: async (payload) => {
        const res = await upsertChannexRoomType(client, payload);
        return { id: res.id, response: res };
      },
      update: async (existingId, payload) => {
        const res = await upsertChannexRoomType(client, payload, existingId);
        return { id: res.id, response: res };
      },
    });

    expect(run1.action).toBe("created");
    expect(run1.skipped).toBe(false);
    expect(run1.id).toBe("chx-rt-101");
    expect(calls).toHaveLength(1);

    // Run 2 with unchanged fields (even with reordered object keys): 0 fetches!
    const run2 = await syncEntityToChannex({
      existingId: run1.id,
      existingSyncHash: run1.syncHash,
      payload: {
        pmsRoomTypeId: "pms-rt-king",
        occ_infants: 1,
        occ_children: 1,
        occ_adults: 3,
        count_of_rooms: 12,
        room_kind: "room" as const,
        title: "Deluxe King",
        property_id: "chx-prop-1",
      },
      create: async (payload) => {
        const res = await upsertChannexRoomType(client, payload);
        return { id: res.id, response: res };
      },
      update: async (existingId, payload) => {
        const res = await upsertChannexRoomType(client, payload, existingId);
        return { id: res.id, response: res };
      },
    });

    expect(run2.action).toBe("skipped");
    expect(run2.skipped).toBe(true);
    expect(run2.id).toBe("chx-rt-101");
    expect(run2.syncHash).toBe(run1.syncHash);
    expect(calls).toHaveLength(1);
  });

  it("deleteChannexTax() issues PUT /api/v1/tax_sets/{id} detaching the tax BEFORE DELETE /api/v1/taxes/{id}", async () => {
    const { client, calls } = createMockClient(() => {
      return new Response(JSON.stringify({ data: { ok: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await deleteChannexTax(client, "tax-to-delete", [
      {
        id: "tax-set-default",
        property_id: "prop-001",
        title: "Default Taxes",
        currency: "INR",
        taxes: [
          { id: "tax-keep-1", level: 0 },
          { id: "tax-to-delete", level: 1 },
        ],
      },
      {
        id: "tax-set-unrelated",
        property_id: "prop-001",
        title: "Unrelated Set",
        currency: "INR",
        taxes: [{ id: "tax-keep-1", level: 0 }],
      },
    ]);

    expect(result.deleted).toBe(true);
    expect(result.updatedTaxSetIds).toEqual(["tax-set-default"]);
    expect(calls).toHaveLength(2);

    // Call 1 MUST be PUT /api/v1/tax_sets/tax-set-default without tax-to-delete
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.url).toBe(
      "https://staging.channex.io/api/v1/tax_sets/tax-set-default",
    );
    const putBody = calls[0]?.body as {
      tax_set: { taxes: Array<{ id: string; level: number }> };
    };
    expect(putBody.tax_set.taxes).toEqual([{ id: "tax-keep-1", level: 0 }]);

    // Call 2 MUST be DELETE /api/v1/taxes/tax-to-delete
    expect(calls[1]?.method).toBe("DELETE");
    expect(calls[1]?.url).toBe(
      "https://staging.channex.io/api/v1/taxes/tax-to-delete",
    );
  });

  it("deleteChannexTaxSet() blocks locked default tax set with 409 ConflictError (local 0-fetch guard & remote 422 mapping)", async () => {
    const { client, calls } = createMockClient(() => {
      return new Response(
        JSON.stringify({
          errors: { detail: "Cannot delete default tax set" },
        }),
        {
          status: 422,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    // Local guard -> 409 ConflictError with 0 fetches
    let localErr: unknown;
    try {
      await deleteChannexTaxSet(client, "tax-set-locked", {
        defaultTaxSetId: "tax-set-locked",
      });
    } catch (err) {
      localErr = err;
    }
    expect(localErr).toBeInstanceOf(ConflictError);
    if (localErr instanceof ConflictError) {
      expect(localErr.statusCode).toBe(409);
    }
    expect(calls).toHaveLength(0);

    // Remote 422 guard -> 409 ConflictError (no retry)
    let remoteErr: unknown;
    try {
      await deleteChannexTaxSet(client, "tax-set-remote-locked");
    } catch (err) {
      remoteErr = err;
    }
    expect(remoteErr).toBeInstanceOf(ConflictError);
    if (remoteErr instanceof ConflictError) {
      expect(remoteErr.statusCode).toBe(409);
    }
    expect(calls).toHaveLength(1);
  });

  it("createChannexHotelPolicy() immediately back-links PUT /api/v1/properties/{id} with { property: { hotel_policy_id } }", async () => {
    const { client, calls } = createMockClient((req) => {
      if (req.method === "POST" && req.url.endsWith("/api/v1/hotel_policies")) {
        return new Response(
          JSON.stringify({ data: { id: "chx-policy-999" } }),
          {
            status: 201,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ data: { id: "chx-prop-55" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const created = await createChannexHotelPolicy(client, {
      property_id: "chx-prop-55",
      title: "Default Policy",
      currency: "INR",
      checkin_from_time: "14:00",
      checkin_to_time: "22:00",
      checkout_from_time: "07:00",
      checkout_to_time: "11:00",
      internet_access_type: "wifi",
      internet_access_coverage: "entire_property",
      internet_access_cost: null,
      parking_type: "none",
      parking_reservation: "not_available",
      parking_is_private: null,
      pets_policy: "not_allowed",
      pets_non_refundable_fee: null,
      pets_refundable_deposit: null,
      smoking_policy: "no_smoking",
      max_count_of_guests: 4,
      infant_max_age: 2,
      children_max_age: 12,
    });

    expect(created.id).toBe("chx-policy-999");
    expect(calls).toHaveLength(2);

    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(
      "https://staging.channex.io/api/v1/hotel_policies",
    );

    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.url).toBe(
      "https://staging.channex.io/api/v1/properties/chx-prop-55",
    );
    expect(calls[1]?.body).toEqual({
      property: {
        hotel_policy_id: "chx-policy-999",
      },
    });
  });

  it("non-forced DELETE receiving Channex 422 maps to 409 ConflictError, NEVER retries with force=true, and only sends ?force=true when explicitly requested", async () => {
    const { client: client422, calls: calls422 } = createMockClient(() => {
      return new Response(
        JSON.stringify({
          errors: { detail: "Entity is mapped to an active OTA channel" },
        }),
        {
          status: 422,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    // Room Type non-forced delete -> 409, strictly 1 fetch, no ?force=true
    let rtErr: unknown;
    try {
      await deleteChannexRoomType(client422, "chx-rt-mapped");
    } catch (err) {
      rtErr = err;
    }
    expect(rtErr).toBeInstanceOf(ConflictError);
    if (rtErr instanceof ConflictError) {
      expect(rtErr.statusCode).toBe(409);
    }
    expect(calls422).toHaveLength(1);
    expect(calls422[0]?.url).toBe(
      "https://staging.channex.io/api/v1/room_types/chx-rt-mapped",
    );
    expect(calls422[0]?.url).not.toContain("force=true");

    // Rate Plan non-forced delete -> 409, strictly 1 additional fetch, no ?force=true
    let rpErr: unknown;
    try {
      await deleteChannexRatePlan(client422, "chx-rp-mapped");
    } catch (err) {
      rpErr = err;
    }
    expect(rpErr).toBeInstanceOf(ConflictError);
    if (rpErr instanceof ConflictError) {
      expect(rpErr.statusCode).toBe(409);
    }
    expect(calls422).toHaveLength(2);
    expect(calls422[1]?.url).toBe(
      "https://staging.channex.io/api/v1/rate_plans/chx-rp-mapped",
    );
    expect(calls422[1]?.url).not.toContain("force=true");

    // Property non-forced delete -> 409, strictly 1 additional fetch, no ?force=true
    let propErr: unknown;
    try {
      await deleteChannexProperty(client422, "chx-prop-mapped");
    } catch (err) {
      propErr = err;
    }
    expect(propErr).toBeInstanceOf(ConflictError);
    if (propErr instanceof ConflictError) {
      expect(propErr.statusCode).toBe(409);
    }
    expect(calls422).toHaveLength(3);
    expect(calls422[2]?.url).not.toContain("force=true");

    // Explicit { force: true } appends ?force=true
    const { client: clientOk, calls: callsOk } = createMockClient(() => {
      return new Response(JSON.stringify({ data: { deleted: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await deleteChannexRoomType(clientOk, "chx-rt-force", { force: true });
    await deleteChannexRatePlan(clientOk, "chx-rp-force", { force: true });
    expect(callsOk).toHaveLength(2);
    expect(callsOk[0]?.url).toBe(
      "https://staging.channex.io/api/v1/room_types/chx-rt-force?force=true",
    );
    expect(callsOk[1]?.url).toBe(
      "https://staging.channex.io/api/v1/rate_plans/chx-rp-force?force=true",
    );
  });
});
