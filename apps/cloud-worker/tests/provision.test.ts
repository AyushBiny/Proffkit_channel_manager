import {
  createChannexConfig,
  createChannexHttpClient,
  type FetchLike,
} from "@proffkit/channex-client";
import {
  ConflictError,
  ForbiddenError,
  type TenantContext,
  ValidationError,
} from "@proffkit/core";
import { describe, expect, it, vi } from "vitest";
import { buildApiServer } from "../src/api.js";
import {
  deactivateHotelChannels,
  handleLicenseStatusChange,
} from "../src/billing/channex-cutoff.js";
import { suspendHotel } from "../src/billing/suspend-hotel.js";
import {
  ChannexProvisionService,
  InMemoryProvisionStateStore,
  type ProvisionHotelInput,
  TAX_AUDIT_GENESIS_HASH,
  verifyTaxAuditChain,
} from "../src/services/channex-provision.service.js";

const DEFAULT_GROUP_ID = "11111111-2222-4333-8444-555555555555";

const OWNER_CTX: TenantContext = {
  hotelId: "hotel-001",
  userId: "user-owner-1",
  role: "OWNER",
  sessionVersion: 1,
};

const MANAGER_CTX: TenantContext = {
  hotelId: "hotel-001",
  userId: "user-manager-1",
  role: "MANAGER",
  sessionVersion: 1,
};

const RECEPTIONIST_CTX: TenantContext = {
  hotelId: "hotel-001",
  userId: "user-recep-1",
  role: "RECEPTIONIST",
  sessionVersion: 1,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

function createMockChannexEnv(options?: {
  defaultGroupId?: string;
  failDeleteStatus?: number;
  channels?: Array<{ id: string; is_active?: boolean }>;
}) {
  const calls: RecordedCall[] = [];
  let seq = 0;

  const fetchMock = vi.fn<FetchLike>(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const path = `${url.pathname}${url.search}`;
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as unknown)
        : undefined;

    calls.push({ method, path, body });

    if (method === "DELETE") {
      if (options?.failDeleteStatus !== undefined) {
        return jsonResponse(
          {
            errors: {
              title: "Entity is mapped to active OTA channel",
            },
          },
          options.failDeleteStatus,
        );
      }
      return new Response(null, { status: 204 });
    }

    if (method === "GET" && url.pathname === "/api/v1/channels") {
      const channelEntries = (options?.channels ?? []).map((ch) => ({
        id: ch.id,
        attributes: { id: ch.id, is_active: ch.is_active ?? true },
      }));
      return jsonResponse({ data: channelEntries }, 200);
    }

    if (method === "POST" && url.pathname.endsWith("/deactivate")) {
      return jsonResponse({ data: { deactivated: true } }, 200);
    }

    if (method === "POST") {
      seq += 1;
      const resourceKind = url.pathname.split("/").pop() ?? "entity";
      return jsonResponse(
        {
          data: {
            id: `chx-${resourceKind}-${seq}`,
          },
        },
        201,
      );
    }

    return jsonResponse({ data: { ok: true } }, 200);
  });

  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "staging-test-key",
    defaultGroupId: options?.defaultGroupId ?? DEFAULT_GROUP_ID,
  });

  const client = createChannexHttpClient(config, fetchMock);
  return { client, fetchMock, calls };
}

function buildFullProvisionInput(): ProvisionHotelInput {
  return {
    property: {
      title: "Proffkit Backpackers Hostel",
      property_type: "hostel",
      currency: "INR",
      email: "ops@backpackers.example.com",
      phone: "+91-9876543210",
      address: "42 Koramangala",
      city: "Bengaluru",
      state: "Karnataka",
      zip_code: "560034",
      country: "IN",
      timezone: "Asia/Kolkata",
      latitude: "12.9352",
      longitude: "77.6245",
      min_price: "400.00",
      max_price: "25000.00",
    },
    hotelPolicy: {
      title: "Standard Hostel Policy",
      currency: "INR",
      checkin_from_time: "13:00",
      checkin_to_time: "23:00",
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
    },
    taxes: [
      {
        taxId: "tax-gst-12",
        title: "GST 12 Percent",
        logic: "percent",
        type: "tax",
        rate: "12.00",
        currency: null,
        is_inclusive: false,
        level: 0,
      },
    ],
    taxSets: [
      {
        taxSetId: "ts-india-default",
        title: "India GST Set",
        currency: "INR",
        taxes: [{ taxId: "tax-gst-12", level: 0 }],
      },
    ],
    roomTypes: [
      {
        roomTypeId: "rt-dorm-8f",
        title: "8-Bed Female Dorm",
        room_kind: "dorm",
        capacity: 8,
        count_of_rooms: 8,
        occ_adults: 1,
        occ_children: 0,
        occ_infants: 0,
        default_occupancy: 1,
        dorm_gender: "FEMALE",
      },
    ],
    // Deliberately list derived child BEFORE base parent to prove orchestrator orders parents first!
    ratePlans: [
      {
        ratePlanId: "rp-breakfast",
        roomTypeId: "rt-dorm-8f",
        title: "Dorm Bed With Breakfast",
        sell_mode: "per_room",
        rate_mode: "derived",
        parentRatePlanId: "rp-base",
        currency: "INR",
        taxSetId: "ts-india-default",
        options: [
          {
            occupancy: 1,
            is_primary: true,
            derived_option: { rate: [["increase_by_amount", "200.00"]] },
          },
        ],
      },
      {
        ratePlanId: "rp-base",
        roomTypeId: "rt-dorm-8f",
        title: "Dorm Bed Only",
        sell_mode: "per_room",
        rate_mode: "manual",
        currency: "INR",
        taxSetId: "ts-india-default",
        options: [{ occupancy: 1, is_primary: true, rate: "799.00" }],
      },
    ],
  };
}

describe("ChannexProvisionService (7-Step Orchestrator, RBAC, Safe Deletes, Zero-Tax Audit)", () => {
  it("executes all 7 steps in strict dependency order, emits INITIAL_FULL_ARI, and skips 100% of HTTP calls on identical 2nd run", async () => {
    const { client, calls } = createMockChannexEnv();
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);

    const run1 = await service.provisionHotel(
      OWNER_CTX,
      buildFullProvisionInput(),
      { userEmail: "owner@backpackers.example.com", ipAddress: "127.0.0.1" },
    );

    expect(run1.channexGroupId).toBe(DEFAULT_GROUP_ID);
    expect(run1.stepsExecuted).toEqual([
      "1:group",
      "2:property",
      "3:hotel_policy",
      "4:taxes_and_tax_sets",
      "5:room_types",
      "6:rate_plans",
      "7:initial_full_ari_outbox",
    ]);

    // Verify exact HTTP call sequence:
    // 0 POST /groups (reused defaultGroupId)
    // 1. POST /api/v1/properties
    // 2. POST /api/v1/hotel_policies
    // 3. PUT  /api/v1/properties/{id} (back-link)
    // 4. POST /api/v1/taxes
    // 5. POST /api/v1/tax_sets
    // 6. POST /api/v1/room_types
    // 7. POST /api/v1/rate_plans (Base manual parent FIRST!)
    // 8. POST /api/v1/rate_plans (Derived child SECOND!)
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/v1/properties",
      "POST /api/v1/hotel_policies",
      `PUT /api/v1/properties/${run1.property.channexId}`,
      "POST /api/v1/taxes",
      "POST /api/v1/tax_sets",
      "POST /api/v1/room_types",
      "POST /api/v1/rate_plans",
      "POST /api/v1/rate_plans",
    ]);

    // Confirm parent rate plan was sent before derived child
    const rpCalls = calls.filter((c) => c.path === "/api/v1/rate_plans");
    const firstRpBody = rpCalls[0]?.body as {
      rate_plan: { title: string; rate_mode: string };
    };
    const secondRpBody = rpCalls[1]?.body as {
      rate_plan: {
        title: string;
        rate_mode: string;
        parent_rate_plan_id: string;
      };
    };
    expect(firstRpBody.rate_plan.rate_mode).toBe("manual");
    expect(secondRpBody.rate_plan.rate_mode).toBe("derived");
    expect(secondRpBody.rate_plan.parent_rate_plan_id).toBe(
      run1.ratePlans[0]?.channexId,
    );

    // Confirm Step 7 emitted 365-day INITIAL_FULL_ARI outbox intent
    expect(run1.outboxIntent).not.toBeNull();
    expect(run1.outboxIntent?.type).toBe("INITIAL_FULL_ARI");
    expect(run1.outboxIntent?.horizonDays).toBe(365);
    expect(run1.outboxIntent?.channexRatePlanIds).toHaveLength(2);

    const outboxList = await store.listOutboxIntents(OWNER_CTX.hotelId);
    expect(outboxList).toHaveLength(1);

    // Run 2 with identical payloads -> strictly 0 HTTP fetches!
    const callCountAfterRun1 = calls.length;
    const run2 = await service.provisionHotel(
      MANAGER_CTX,
      buildFullProvisionInput(),
    );
    expect(calls.length).toBe(callCountAfterRun1);
    expect(run2.property.action).toBe("skipped");
    expect(run2.hotelPolicy?.action).toBe("skipped");
    expect(run2.taxes[0]?.action).toBe("skipped");
    expect(run2.taxSets[0]?.action).toBe("skipped");
    expect(run2.roomTypes[0]?.action).toBe("skipped");
    expect(run2.ratePlans.every((rp) => rp.action === "skipped")).toBe(true);
    expect(run2.outboxIntent).toBeNull();
  });

  it("enforces strict RBAC: RECEPTIONIST -> 403 on all methods, MANAGER -> 403 on force=true, OWNER -> allowed", async () => {
    const { client } = createMockChannexEnv();
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);

    await expect(
      service.provisionHotel(RECEPTIONIST_CTX, buildFullProvisionInput()),
    ).rejects.toBeInstanceOf(ForbiddenError);

    await expect(
      service.saveTaxRule(RECEPTIONIST_CTX, {
        taxId: "t1",
        title: "GST",
        logic: "percent",
        type: "tax",
        rate: "12.00",
        currency: null,
        is_inclusive: false,
        level: 0,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    await service.provisionHotel(OWNER_CTX, buildFullProvisionInput());

    await expect(
      service.deleteRoomType(RECEPTIONIST_CTX, "rt-dorm-8f"),
    ).rejects.toBeInstanceOf(ForbiddenError);

    await expect(
      service.deleteRoomType(MANAGER_CTX, "rt-dorm-8f", { force: true }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    await expect(
      service.deleteRatePlan(MANAGER_CTX, "rp-breakfast", { force: true }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // OWNER with force=true succeeds on child rate plan
    const delChild = await service.deleteRatePlan(OWNER_CTX, "rp-breakfast", {
      force: true,
    });
    expect(delChild.deleted).toBe(true);
  });

  it("blocks deleting a base rate plan with active children (409, 0 fetches) and leaves local store untouched on Channex 422", async () => {
    const { client, calls } = createMockChannexEnv({ failDeleteStatus: 422 });
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);

    await service.provisionHotel(OWNER_CTX, buildFullProvisionInput());
    const countBeforeDelete = calls.length;

    // 1. Base rate plan still has active derived child -> 409 with 0 fetches
    await expect(
      service.deleteRatePlan(OWNER_CTX, "rp-base"),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(calls.length).toBe(countBeforeDelete);

    // 2. Non-forced delete on child rate plan receives Channex 422 -> 409 ConflictError & local store untouched
    await expect(
      service.deleteRatePlan(OWNER_CTX, "rp-breakfast"),
    ).rejects.toBeInstanceOf(ConflictError);

    const stateAfter422 = await store.getHotelState(OWNER_CTX.hotelId);
    expect(stateAfter422.ratePlans.has("rp-breakfast")).toBe(true);
    expect(stateAfter422.ratePlans.has("rp-base")).toBe(true);

    // 3. Non-forced delete on room type receives Channex 422 -> 409 & local store untouched
    await expect(
      service.deleteRoomType(OWNER_CTX, "rt-dorm-8f"),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(stateAfter422.roomTypes.has("rt-dorm-8f")).toBe(true);
  });

  it("enforces 3-Layer Zero-Tax Legal Shield and maintains tamper-evident SHA-256 hash-chained audit trail", async () => {
    const { client, calls } = createMockChannexEnv();
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);

    // 0% tax without taxZeroDisclaimerAccepted -> 422 ValidationError (0 fetches)
    await expect(
      service.saveTaxRule(OWNER_CTX, {
        taxId: "tax-exempt-0",
        title: "GST Exempt 0 Percent",
        logic: "percent",
        type: "tax",
        rate: "0.00",
        currency: null,
        is_inclusive: false,
        level: 0,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls.length).toBe(0);

    // 0% tax WITH taxZeroDisclaimerAccepted: true -> succeeds & appends genesis audit record
    const savedZero = await service.saveTaxRule(
      OWNER_CTX,
      {
        taxId: "tax-exempt-0",
        title: "GST Exempt 0 Percent",
        logic: "percent",
        type: "tax",
        rate: "0.00",
        currency: null,
        is_inclusive: false,
        level: 0,
        taxZeroDisclaimerAccepted: true,
      },
      { userEmail: "owner@hotel.test", ipAddress: "10.0.0.1" },
    );
    expect(savedZero.tax.isZeroTax).toBe(true);
    expect(savedZero.auditRecord?.prev_row_sha256).toBe(TAX_AUDIT_GENESIS_HASH);
    expect(calls.length).toBe(0);

    // Second edit appends linked audit record
    const savedNonZero = await service.saveTaxRule(
      MANAGER_CTX,
      {
        taxId: "tax-exempt-0",
        title: "GST 12 Percent",
        logic: "percent",
        type: "tax",
        rate: "12.00",
        currency: null,
        is_inclusive: false,
        level: 0,
      },
      { userEmail: "manager@hotel.test", ipAddress: "10.0.0.2" },
    );

    const chain = await store.listTaxAuditRecords(OWNER_CTX.hotelId);
    expect(chain).toHaveLength(2);
    expect(chain[0]?.prev_row_sha256).toBe(TAX_AUDIT_GENESIS_HASH);
    expect(chain[1]?.prev_row_sha256).toBe(chain[0]?.row_sha256);
    expect(savedNonZero.auditRecord?.row_sha256).toBe(chain[1]?.row_sha256);
    expect(verifyTaxAuditChain(chain)).toBe(true);

    // Tampering a single field invalidates chain verification
    const [firstAudit, secondAudit] = chain;
    if (firstAudit === undefined || secondAudit === undefined) {
      throw new Error("Expected two tax audit records");
    }
    const tampered = [firstAudit, { ...secondAudit, role: "OWNER" as const }];
    expect(verifyTaxAuditChain(tampered)).toBe(false);
  });

  it("reuses a single shared Channex group across multiple hotels (POST /groups called at most once when unconfigured)", async () => {
    const { client, calls } = createMockChannexEnv();
    // Simulate unconfigured defaultGroupId to verify single POST /groups fallback
    const unconfiguredClient = {
      ...client,
      config: { ...client.config, defaultGroupId: "" },
    };
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(unconfiguredClient, store);

    const h1 = await service.provisionHotel(OWNER_CTX, {
      property: buildFullProvisionInput().property,
    });
    const h2 = await service.provisionHotel(
      { ...OWNER_CTX, hotelId: "hotel-002" },
      { property: buildFullProvisionInput().property },
    );

    const groupPosts = calls.filter(
      (c) => c.method === "POST" && c.path === "/api/v1/groups",
    );
    expect(groupPosts).toHaveLength(1);
    expect(h1.channexGroupId).toBe(h2.channexGroupId);
  });

  it("detaches tax from parent tax set before DELETE and blocks deleting locked default tax set (409, 0 fetches)", async () => {
    const { client, calls } = createMockChannexEnv();
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);

    const provisioned = await service.provisionHotel(
      OWNER_CTX,
      buildFullProvisionInput(),
    );
    const countBeforeDefaultTaxSetDel = calls.length;

    // Default tax set deletion blocked with 409 & 0 fetches
    await expect(
      service.deleteTaxSet(OWNER_CTX, "ts-india-default"),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(calls.length).toBe(countBeforeDefaultTaxSetDel);

    // Deleting a tax sends PUT /tax_sets/{id} BEFORE DELETE /taxes/{id}
    const countBeforeTaxDel = calls.length;
    const deletedTax = await service.deleteTax(OWNER_CTX, "tax-gst-12");
    expect(deletedTax.deleted).toBe(true);
    expect(deletedTax.updatedTaxSetIds).toEqual([
      provisioned.taxSets[0]?.channexId,
    ]);

    const taxDeleteSequence = calls
      .slice(countBeforeTaxDel)
      .map((c) => `${c.method} ${c.path}`);
    expect(taxDeleteSequence).toEqual([
      `PUT /api/v1/tax_sets/${provisioned.taxSets[0]?.channexId}`,
      `DELETE /api/v1/taxes/${provisioned.taxes[0]?.channexId}`,
    ]);
  });
});

describe("Billing Cutoff & Suspend Hotel", () => {
  it("triggers deactivateHotelChannels when flipping to DESK_ONLY_OWNED or SUSPENDED", async () => {
    const { client, calls } = createMockChannexEnv({
      channels: [{ id: "ch-booking-1" }, { id: "ch-expedia-2" }],
    });
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);
    await service.provisionHotel(OWNER_CTX, buildFullProvisionInput());

    // Active status does NOT trigger cutoff
    const activeChange = await handleLicenseStatusChange(
      OWNER_CTX,
      "ACTIVE_AMC",
      { store, client },
    );
    expect(activeChange.cutoffTriggered).toBe(false);
    expect(activeChange.entitlements.otaChannelSync).toBe(true);

    // Flipping to DESK_ONLY_OWNED triggers Channex channel deactivation
    const deskChange = await handleLicenseStatusChange(
      OWNER_CTX,
      "DESK_ONLY_OWNED",
      { store, client },
    );
    expect(deskChange.cutoffTriggered).toBe(true);
    expect(deskChange.entitlements.otaChannelSync).toBe(false);
    expect(deskChange.entitlements.desktopOfflinePms).toBe(true);
    expect(deskChange.deactivatedChannelIds).toEqual([
      "ch-booking-1",
      "ch-expedia-2",
    ]);
    expect(
      calls.some((c) => c.path === "/api/v1/channels/ch-booking-1/deactivate"),
    ).toBe(true);

    // Seed an active channel and test suspendHotel()
    const state = await store.getHotelState(OWNER_CTX.hotelId);
    state.activeChannelIds = ["ch-agoda-3"];
    await store.saveHotelState(OWNER_CTX.hotelId, state);

    const deactivatedBySpy: string[] = [];
    const suspended = await suspendHotel(OWNER_CTX, {
      store,
      reason: "Non-payment grace expired",
      deactivateChannel: async (id) => {
        deactivatedBySpy.push(id);
      },
    });
    expect(suspended.licenseStatus).toBe("SUSPENDED");
    expect(suspended.cutoffTriggered).toBe(true);
    expect(suspended.reason).toBe("Non-payment grace expired");
    expect(deactivatedBySpy).toEqual(["ch-agoda-3"]);

    // RECEPTIONIST cannot invoke cutoff
    await expect(
      deactivateHotelChannels(RECEPTIONIST_CTX, { store }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("Fastify Provision Routes (/api/v1/hotels/:hotelId/provision/*)", () => {
  it("enforces tenant hotelId match, RECEPTIONIST 403, MANAGER force=true 403, and full provision flow", async () => {
    const { client } = createMockChannexEnv();
    const store = new InMemoryProvisionStateStore();
    const app = buildApiServer({
      channexClient: client,
      provisionStore: store,
      logLevel: "silent",
    });

    try {
      // 1. Cross-tenant mismatch -> 403
      const mismatchRes = await app.inject({
        method: "POST",
        url: "/api/v1/hotels/hotel-other/provision/full",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u1",
          "x-user-role": "OWNER",
          "content-type": "application/json",
        },
        payload: JSON.stringify(buildFullProvisionInput()),
      });
      expect(mismatchRes.statusCode).toBe(403);

      // 2. RECEPTIONIST -> 403 on all provision routes
      const recepFull = await app.inject({
        method: "POST",
        url: "/api/v1/hotels/hotel-001/provision/full",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-rec",
          "x-user-role": "RECEPTIONIST",
          "content-type": "application/json",
        },
        payload: JSON.stringify({}),
      });
      expect(recepFull.statusCode).toBe(403);

      const recepTax = await app.inject({
        method: "POST",
        url: "/api/v1/hotels/hotel-001/provision/taxes",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-rec",
          "x-user-role": "RECEPTIONIST",
          "content-type": "application/json",
        },
        payload: JSON.stringify({}),
      });
      expect(recepTax.statusCode).toBe(403);

      // 3. OWNER full provision -> 200
      const okFull = await app.inject({
        method: "POST",
        url: "/api/v1/hotels/hotel-001/provision/full",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-own",
          "x-user-role": "OWNER",
          "content-type": "application/json",
        },
        payload: JSON.stringify(buildFullProvisionInput()),
      });
      expect(okFull.statusCode).toBe(200);

      // 4. MANAGER with ?force=true -> 403
      const mgrForceRoom = await app.inject({
        method: "DELETE",
        url: "/api/v1/hotels/hotel-001/provision/room-types/rt-dorm-8f?force=true",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-mgr",
          "x-user-role": "MANAGER",
        },
      });
      expect(mgrForceRoom.statusCode).toBe(403);

      const mgrForceRp = await app.inject({
        method: "DELETE",
        url: "/api/v1/hotels/hotel-001/provision/rate-plans/rp-breakfast?force=true",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-mgr",
          "x-user-role": "MANAGER",
        },
      });
      expect(mgrForceRp.statusCode).toBe(403);

      // 5. Base rate plan with active child -> 409
      const parentConflict = await app.inject({
        method: "DELETE",
        url: "/api/v1/hotels/hotel-001/provision/rate-plans/rp-base",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-own",
          "x-user-role": "OWNER",
        },
      });
      expect(parentConflict.statusCode).toBe(409);

      // 6. OWNER with ?force=true on child rate plan -> 200
      const ownerForceRp = await app.inject({
        method: "DELETE",
        url: "/api/v1/hotels/hotel-001/provision/rate-plans/rp-breakfast?force=true",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-own",
          "x-user-role": "OWNER",
        },
      });
      expect(ownerForceRp.statusCode).toBe(200);

      // 7. License status flip to DESK_ONLY_OWNED -> 200 with cutoffTriggered: true
      const cutoffRes = await app.inject({
        method: "POST",
        url: "/api/v1/hotels/hotel-001/provision/license-status",
        headers: {
          "x-hotel-id": "hotel-001",
          "x-user-id": "u-own",
          "x-user-role": "OWNER",
          "content-type": "application/json",
        },
        payload: JSON.stringify({
          status: "DESK_ONLY_OWNED",
          channelIds: ["ch-1"],
        }),
      });
      expect(cutoffRes.statusCode).toBe(200);
      const cutoffBody = cutoffRes.json() as {
        cutoffTriggered: boolean;
        deactivatedChannelIds: string[];
      };
      expect(cutoffBody.cutoffTriggered).toBe(true);
      expect(cutoffBody.deactivatedChannelIds).toEqual(["ch-1"]);
    } finally {
      await app.close();
    }
  });
});
