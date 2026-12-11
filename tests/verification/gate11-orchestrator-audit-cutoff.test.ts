import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildApiServer } from "../../apps/cloud-worker/dist/api.js";
import {
  deactivateHotelChannels,
  handleLicenseStatusChange,
} from "../../apps/cloud-worker/dist/billing/channex-cutoff.js";
import { suspendHotel } from "../../apps/cloud-worker/dist/billing/suspend-hotel.js";
import {
  ChannexProvisionService,
  INITIAL_FULL_ARI_HORIZON_DAYS,
  InMemoryProvisionStateStore,
  type ProvisionHotelInput,
  TAX_AUDIT_GENESIS_HASH,
  verifyTaxAuditChain,
} from "../../apps/cloud-worker/dist/services/channex-provision.service.js";
import {
  createChannexConfig,
  createChannexHttpClient,
} from "../../packages/channex-client/dist/index.js";
import {
  ConflictError,
  ForbiddenError,
  type TenantContext,
  ValidationError,
} from "../../packages/core/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SHARED_GROUP_ID = "11111111-2222-4333-8444-555555555555";

interface HttpCall {
  method: string;
  path: string;
  url: string;
  body: unknown;
}

function createMockChannexHarness(
  customHandler?: (call: HttpCall, index: number) => Response | undefined,
) {
  const calls: HttpCall[] = [];
  let seq = 0;

  const config = createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "mock_staging_key_gate11",
    defaultGroupId: SHARED_GROUP_ID,
  });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsedUrl = new URL(url);
    const call: HttpCall = {
      method: init?.method ?? "GET",
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      url,
      body:
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as unknown)
          : undefined,
    };
    const index = calls.length;
    calls.push(call);

    if (customHandler !== undefined) {
      const override = customHandler(call, index);
      if (override !== undefined) {
        return override;
      }
    }

    seq += 1;
    const prefix = parsedUrl.pathname.split("/").pop() ?? "entity";
    return new Response(
      JSON.stringify({ data: { id: `chx-${prefix}-${seq}` } }),
      {
        status: call.method === "POST" ? 201 : 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  };

  return {
    client: createChannexHttpClient(config, mockFetch),
    calls,
  };
}

function buildOwnerContext(hotelId = "hotel-gate11-1"): TenantContext {
  return {
    hotelId,
    userId: "user-owner-1",
    role: "OWNER",
    sessionVersion: 1,
  };
}

function buildManagerContext(hotelId = "hotel-gate11-1"): TenantContext {
  return {
    hotelId,
    userId: "user-manager-1",
    role: "MANAGER",
    sessionVersion: 1,
  };
}

function buildReceptionistContext(hotelId = "hotel-gate11-1"): TenantContext {
  return {
    hotelId,
    userId: "user-receptionist-1",
    role: "RECEPTIONIST",
    sessionVersion: 1,
  };
}

function buildFullProvisionInput(): ProvisionHotelInput {
  return {
    property: {
      title: "Proffkit Gate 11 Hostel",
      property_type: "hostel",
      currency: "INR",
      email: "ops@gate11hostel.in",
      phone: "+91-9876543210",
      address: "100 Indiranagar Rd",
      city: "Bengaluru",
      state: "Karnataka",
      zip_code: "560038",
      country: "IN",
      timezone: "Asia/Kolkata",
      latitude: "12.9784",
      longitude: "77.6408",
      min_price: "300.00",
      max_price: "25000.00",
    },
    hotelPolicy: {
      title: "Gate 11 Policy",
      currency: "INR",
      checkin_from_time: "14:00",
      checkin_to_time: "22:00",
      checkout_from_time: "06:00",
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
        taxSetId: "ts-default-inr",
        title: "Default INR Taxes",
        currency: "INR",
        taxes: [{ taxId: "tax-gst-12", level: 0 }],
        isDefault: true,
      },
    ],
    roomTypes: [
      {
        roomTypeId: "rt-dorm-f8",
        title: "8-Bed Female Dorm",
        room_kind: "dorm",
        capacity: 8,
        count_of_rooms: 16,
        occ_adults: 1,
        occ_children: 0,
        occ_infants: 0,
        dorm_gender: "FEMALE",
      },
    ],
    // Intentionally put derived child BEFORE base manual parent to prove topological sorting
    ratePlans: [
      {
        ratePlanId: "rp-derived-breakfast",
        roomTypeId: "rt-dorm-f8",
        title: "Dorm Bed With Breakfast",
        sell_mode: "per_room",
        rate_mode: "derived",
        parentRatePlanId: "rp-base-manual",
        taxSetId: "ts-default-inr",
        currency: "INR",
        options: [
          {
            occupancy: 1,
            is_primary: true,
            derived_option: { rate: [["increase_by_amount", "200.00"]] },
          },
        ],
      },
      {
        ratePlanId: "rp-base-manual",
        roomTypeId: "rt-dorm-f8",
        title: "Dorm Bed Base",
        sell_mode: "per_room",
        rate_mode: "manual",
        taxSetId: "ts-default-inr",
        currency: "INR",
        options: [{ occupancy: 1, is_primary: true, rate: "799.00" }],
      },
    ],
  };
}

describe("Gate 11: 7-Step Orchestrator, RBAC, Safe Deletes, Tax Audit Chain, Cutoff & Smoke Script", () => {
  it("executes 7-step orchestrator in strict dependency order, emits 365-day INITIAL_FULL_ARI outbox intent, and makes 0 fetches on unchanged 2nd run", async () => {
    const { client, calls } = createMockChannexHarness();
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);
    const owner = buildOwnerContext();
    const input = buildFullProvisionInput();

    const run1 = await service.provisionHotel(owner, input, {
      userEmail: "owner@gate11hostel.in",
      ipAddress: "127.0.0.1",
    });

    expect(run1.channexGroupId).toBe(SHARED_GROUP_ID);
    expect(run1.stepsExecuted).toEqual([
      "1:group",
      "2:property",
      "3:hotel_policy",
      "4:taxes_and_tax_sets",
      "5:room_types",
      "6:rate_plans",
      "7:initial_full_ari_outbox",
    ]);

    // Exact HTTP call order:
    // 0: POST /api/v1/properties
    // 1: POST /api/v1/hotel_policies
    // 2: PUT  /api/v1/properties/{id} (back-link)
    // 3: POST /api/v1/taxes
    // 4: POST /api/v1/tax_sets
    // 5: POST /api/v1/room_types
    // 6: POST /api/v1/rate_plans (Base manual FIRST!)
    // 7: POST /api/v1/rate_plans (Derived child SECOND!)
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

    // Verify Base manual rate plan created BEFORE Derived child referencing its Channex ID
    const firstRpBody = calls[6]?.body as {
      rate_plan: { rate_mode: string; title: string };
    };
    const secondRpBody = calls[7]?.body as {
      rate_plan: { rate_mode: string; parent_rate_plan_id?: string };
    };
    expect(firstRpBody.rate_plan.rate_mode).toBe("manual");
    expect(secondRpBody.rate_plan.rate_mode).toBe("derived");
    const basePlanResult = run1.ratePlans.find(
      (rp) => rp.ratePlanId === "rp-base-manual",
    );
    expect(secondRpBody.rate_plan.parent_rate_plan_id).toBe(
      basePlanResult?.channexId,
    );

    // Step 7: 365-day INITIAL_FULL_ARI outbox intent emitted
    expect(run1.outboxIntent).not.toBeNull();
    expect(run1.outboxIntent?.type).toBe("INITIAL_FULL_ARI");
    expect(run1.outboxIntent?.horizonDays).toBe(INITIAL_FULL_ARI_HORIZON_DAYS);
    expect(run1.outboxIntent?.horizonDays).toBe(365);
    expect(run1.outboxIntent?.channexRatePlanIds).toHaveLength(2);
    const outboxList = await store.listOutboxIntents(owner.hotelId);
    expect(outboxList).toHaveLength(1);

    // Run 2 with identical payloads MUST make 0 additional fetch calls
    const callCountAfterRun1 = calls.length;
    const run2 = await service.provisionHotel(owner, input);
    expect(calls).toHaveLength(callCountAfterRun1);
    expect(run2.property.action).toBe("skipped");
    expect(run2.hotelPolicy?.action).toBe("skipped");
    expect(run2.taxes[0]?.action).toBe("skipped");
    expect(run2.taxSets[0]?.action).toBe("skipped");
    expect(run2.roomTypes[0]?.action).toBe("skipped");
    expect(run2.ratePlans.every((rp) => rp.action === "skipped")).toBe(true);
    expect(run2.outboxIntent).toBeNull();
  });

  it("enforces strict RBAC: RECEPTIONIST gets 403 on all provision routes & service methods; MANAGER gets 403 on ?force=true while OWNER succeeds", async () => {
    const { client, calls } = createMockChannexHarness();
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);
    const hotelId = "hotel-rbac-1";
    const owner = buildOwnerContext(hotelId);
    const manager = buildManagerContext(hotelId);
    const receptionist = buildReceptionistContext(hotelId);

    // Seed hotel via OWNER so entities exist for delete tests
    await service.provisionHotel(owner, buildFullProvisionInput());
    const callsAfterSeed = calls.length;

    // 1. Direct service RBAC checks for RECEPTIONIST -> 403 ForbiddenError, 0 fetches
    const receptionistServiceCalls: Array<() => Promise<unknown>> = [
      () => service.provisionHotel(receptionist, buildFullProvisionInput()),
      () =>
        service.saveTaxRule(receptionist, {
          taxId: "tax-r-1",
          title: "GST",
          logic: "percent",
          type: "tax",
          rate: "12.00",
          currency: null,
          is_inclusive: false,
          level: 0,
        }),
      () => service.deleteRoomType(receptionist, "rt-dorm-f8"),
      () => service.deleteRatePlan(receptionist, "rp-derived-breakfast"),
      () => service.deleteTax(receptionist, "tax-gst-12"),
      () => service.deleteTaxSet(receptionist, "ts-default-inr"),
    ];

    for (const attempt of receptionistServiceCalls) {
      let caught: unknown;
      try {
        await attempt();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ForbiddenError);
      if (caught instanceof ForbiddenError) {
        expect(caught.statusCode).toBe(403);
      }
    }
    expect(calls).toHaveLength(callsAfterSeed);

    // 2. Fastify route RBAC checks for RECEPTIONIST across ALL 7 routes -> 403
    const app = buildApiServer({ provisionService: service });
    await app.ready();

    try {
      const receptionistHeaders = {
        "x-hotel-id": hotelId,
        "x-user-id": receptionist.userId,
        "x-user-role": "RECEPTIONIST",
        "x-session-version": "1",
      };

      const routeChecks: Array<{
        method: "POST" | "DELETE";
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        {
          method: "POST",
          url: `/api/v1/hotels/${hotelId}/provision/full`,
          payload: { property: {} },
        },
        {
          method: "POST",
          url: `/api/v1/hotels/${hotelId}/provision/taxes`,
          payload: {
            taxId: "t1",
            title: "GST",
            logic: "percent",
            type: "tax",
            rate: "12.00",
            currency: null,
            is_inclusive: false,
            level: 0,
          },
        },
        {
          method: "DELETE",
          url: `/api/v1/hotels/${hotelId}/provision/room-types/rt-dorm-f8`,
        },
        {
          method: "DELETE",
          url: `/api/v1/hotels/${hotelId}/provision/rate-plans/rp-derived-breakfast`,
        },
        {
          method: "DELETE",
          url: `/api/v1/hotels/${hotelId}/provision/taxes/tax-gst-12`,
        },
        {
          method: "DELETE",
          url: `/api/v1/hotels/${hotelId}/provision/tax-sets/ts-default-inr`,
        },
        {
          method: "POST",
          url: `/api/v1/hotels/${hotelId}/provision/license-status`,
          payload: { status: "DESK_ONLY_OWNED" },
        },
      ];

      for (const req of routeChecks) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          headers: receptionistHeaders,
          ...(req.payload !== undefined ? { payload: req.payload } : {}),
        });
        expect(res.statusCode, `${req.method} ${req.url} must return 403`).toBe(
          403,
        );
      }
      expect(calls).toHaveLength(callsAfterSeed);

      // 3. MANAGER gets 403 on ?force=true (both route & service), while OWNER succeeds
      const managerHeaders = {
        "x-hotel-id": hotelId,
        "x-user-id": manager.userId,
        "x-user-role": "MANAGER",
        "x-session-version": "1",
      };
      const ownerHeaders = {
        "x-hotel-id": hotelId,
        "x-user-id": owner.userId,
        "x-user-role": "OWNER",
        "x-session-version": "1",
      };

      const mgrForceRpRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/hotels/${hotelId}/provision/rate-plans/rp-derived-breakfast?force=true`,
        headers: managerHeaders,
      });
      expect(mgrForceRpRes.statusCode).toBe(403);

      const mgrForceRtRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/hotels/${hotelId}/provision/room-types/rt-dorm-f8?force=true`,
        headers: managerHeaders,
      });
      expect(mgrForceRtRes.statusCode).toBe(403);

      let mgrServiceErr: unknown;
      try {
        await service.deleteRoomType(manager, "rt-dorm-f8", { force: true });
      } catch (err) {
        mgrServiceErr = err;
      }
      expect(mgrServiceErr).toBeInstanceOf(ForbiddenError);
      expect(calls).toHaveLength(callsAfterSeed);

      // OWNER succeeds on ?force=true and forwards ?force=true to Channex
      const ownerForceRpRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/hotels/${hotelId}/provision/rate-plans/rp-derived-breakfast?force=true`,
        headers: ownerHeaders,
      });
      expect(ownerForceRpRes.statusCode).toBe(200);
      const lastCall = calls[calls.length - 1];
      expect(lastCall?.method).toBe("DELETE");
      expect(lastCall?.path).toContain("?force=true");
    } finally {
      await app.close();
    }
  });

  it("fails TypeScript compilation when calling ChannexProvisionService without valid 4-field TenantContext.hotelId", () => {
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpDir = path.join(
      REPO_ROOT,
      "tests",
      "verification",
      `.tmp-service-tenant-tsc-${suffix}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });

    const fixturePath = path.join(tmpDir, "missing-hotel-id.ts");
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
          'import type { ChannexProvisionService } from "../../../apps/cloud-worker/dist/services/channex-provision.service.js";',
          "export function invalidServiceCall(service: ChannexProvisionService) {",
          "  // Missing hotelId on TenantContext MUST fail tsc --noEmit",
          '  return service.deleteRoomType({ userId: "u-1", role: "OWNER", sessionVersion: 1 }, "rt-1");',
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
            include: ["./missing-hotel-id.ts"],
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
        /TS2345|hotelId/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks deleting a Base Rate Plan with active children (409, 0 fetches) and leaves local store untouched on Channex 422 non-forced delete", async () => {
    let rejectDeletesWith422 = false;
    const { client, calls } = createMockChannexHarness((call) => {
      if (rejectDeletesWith422 && call.method === "DELETE") {
        return new Response(
          JSON.stringify({ errors: { detail: "Mapped to active channel" } }),
          {
            status: 422,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return undefined;
    });

    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);
    const owner = buildOwnerContext("hotel-delete-guards");

    await service.provisionHotel(owner, buildFullProvisionInput());
    const callsBeforeDeletes = calls.length;

    // 1. Deleting Base Rate Plan while derived child exists -> 409 ConflictError, 0 fetches
    let parentErr: unknown;
    try {
      await service.deleteRatePlan(owner, "rp-base-manual");
    } catch (err) {
      parentErr = err;
    }
    expect(parentErr).toBeInstanceOf(ConflictError);
    if (parentErr instanceof ConflictError) {
      expect(parentErr.statusCode).toBe(409);
    }
    expect(calls).toHaveLength(callsBeforeDeletes);

    // Local store still has both rate plans
    const stateAfterParentCheck = await store.getHotelState(owner.hotelId);
    expect(stateAfterParentCheck.ratePlans.has("rp-base-manual")).toBe(true);
    expect(stateAfterParentCheck.ratePlans.has("rp-derived-breakfast")).toBe(
      true,
    );

    // 2. Non-forced delete failing with Channex 422 maps to 409 and leaves local store untouched (no force retry!)
    rejectDeletesWith422 = true;

    let childDeleteErr: unknown;
    try {
      await service.deleteRatePlan(owner, "rp-derived-breakfast");
    } catch (err) {
      childDeleteErr = err;
    }
    expect(childDeleteErr).toBeInstanceOf(ConflictError);
    if (childDeleteErr instanceof ConflictError) {
      expect(childDeleteErr.statusCode).toBe(409);
    }
    expect(calls).toHaveLength(callsBeforeDeletes + 1);
    expect(calls[calls.length - 1]?.path).not.toContain("force=true");

    let rtDeleteErr: unknown;
    try {
      await service.deleteRoomType(owner, "rt-dorm-f8");
    } catch (err) {
      rtDeleteErr = err;
    }
    expect(rtDeleteErr).toBeInstanceOf(ConflictError);
    if (rtDeleteErr instanceof ConflictError) {
      expect(rtDeleteErr.statusCode).toBe(409);
    }
    expect(calls).toHaveLength(callsBeforeDeletes + 2);
    expect(calls[calls.length - 1]?.path).not.toContain("force=true");

    // Local ProvisionStateStore MUST remain untouched!
    const stateAfter422 = await store.getHotelState(owner.hotelId);
    expect(stateAfter422.ratePlans.has("rp-derived-breakfast")).toBe(true);
    expect(stateAfter422.roomTypes.has("rt-dorm-f8")).toBe(true);
  });

  it("enforces 3-Layer Zero-Tax Legal Shield (422 without disclaimer) and maintains verifiable SHA-256 hash-chained audit records across edits", async () => {
    const { client, calls } = createMockChannexHarness();
    const store = new InMemoryProvisionStateStore();
    const service = new ChannexProvisionService(client, store);
    const owner = buildOwnerContext("hotel-zero-tax");

    // 0% tax WITHOUT taxZeroDisclaimerAccepted: true -> 422 ValidationError, 0 fetches, 0 audit rows
    let caught: unknown;
    try {
      await service.saveTaxRule(owner, {
        taxId: "tax-exempt-0",
        title: "Exempt Tariff 0%",
        logic: "percent",
        type: "tax",
        rate: "0.00",
        currency: null,
        is_inclusive: false,
        level: 0,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    if (caught instanceof ValidationError) {
      expect(caught.statusCode).toBe(422);
    }
    expect(calls).toHaveLength(0);
    expect(await store.listTaxAuditRecords(owner.hotelId)).toHaveLength(0);

    // Save 0% tax WITH taxZeroDisclaimerAccepted: true -> succeeds & appends audit row 0
    const save1 = await service.saveTaxRule(
      owner,
      {
        taxId: "tax-exempt-0",
        title: "Exempt Tariff 0%",
        logic: "percent",
        type: "tax",
        rate: "0.00",
        currency: null,
        is_inclusive: false,
        level: 0,
        taxZeroDisclaimerAccepted: true,
      },
      { userEmail: "owner@hotel.in", ipAddress: "10.0.0.5" },
    );
    expect(save1.tax.isZeroTax).toBe(true);
    expect(save1.tax.taxZeroDisclaimerAccepted).toBe(true);
    expect(save1.auditRecord?.prev_row_sha256).toBe(TAX_AUDIT_GENESIS_HASH);

    // Subsequent edit -> appends audit row 1 linked to row 0
    const save2 = await service.saveTaxRule(
      owner,
      {
        taxId: "tax-exempt-0",
        title: "GST 12% Slab",
        logic: "percent",
        type: "tax",
        rate: "12.00",
        currency: null,
        is_inclusive: false,
        level: 0,
      },
      { userEmail: "owner@hotel.in", ipAddress: "10.0.0.5" },
    );

    const save3 = await service.saveTaxRule(
      owner,
      {
        taxId: "tax-exempt-0",
        title: "GST 18% Luxury Slab",
        logic: "percent",
        type: "tax",
        rate: "18.00",
        currency: null,
        is_inclusive: false,
        level: 0,
      },
      { userEmail: "owner@hotel.in", ipAddress: "10.0.0.5" },
    );

    const chain = await store.listTaxAuditRecords(owner.hotelId);
    expect(chain).toHaveLength(3);
    expect(chain[0]?.prev_row_sha256).toBe(TAX_AUDIT_GENESIS_HASH);
    expect(chain[1]?.prev_row_sha256).toBe(chain[0]?.row_sha256);
    expect(chain[2]?.prev_row_sha256).toBe(chain[1]?.row_sha256);
    expect(save2.auditRecord?.oldValue).toMatchObject({ rate: "0.00" });
    expect(save3.auditRecord?.oldValue).toMatchObject({ rate: "12.00" });
    expect(verifyTaxAuditChain(chain)).toBe(true);

    // Tampering any historical record invalidates the hash chain
    const first = chain[0];
    expect(first).toBeDefined();
    if (first !== undefined) {
      const tampered = [
        { ...first, ipAddress: "192.168.1.99" },
        ...chain.slice(1),
      ];
      expect(verifyTaxAuditChain(tampered)).toBe(false);
    }
  });

  it("triggers deactivateHotelChannels() when LicenseStatus flips to DESK_ONLY_OWNED or SUSPENDED, and suspendHotel() sets SUSPENDED + calls cutoff", async () => {
    const { client, calls } = createMockChannexHarness();
    const store = new InMemoryProvisionStateStore();
    const owner = buildOwnerContext("hotel-cutoff-1");

    // Seed active channels for hotel
    const state = await store.getHotelState(owner.hotelId);
    state.activeChannelIds = ["ch-booking-1", "ch-expedia-2"];
    await store.saveHotelState(owner.hotelId, state);

    // 1. Flip to DESK_ONLY_OWNED -> triggers deactivateHotelChannels()
    const deskCutoffCalls: string[] = [];
    const deskResult = await handleLicenseStatusChange(
      owner,
      "DESK_ONLY_OWNED",
      {
        store,
        client,
        deactivateChannels: async (ctx, deps) => {
          const res = await deactivateHotelChannels(ctx, deps);
          deskCutoffCalls.push(...res.deactivatedChannelIds);
          return res;
        },
      },
    );

    expect(deskResult.newStatus).toBe("DESK_ONLY_OWNED");
    expect(deskResult.cutoffTriggered).toBe(true);
    expect(deskResult.deactivatedChannelIds).toEqual([
      "ch-booking-1",
      "ch-expedia-2",
    ]);
    expect(deskCutoffCalls).toEqual(["ch-booking-1", "ch-expedia-2"]);
    expect(
      calls.filter(
        (c) =>
          c.method === "POST" &&
          c.path.includes("/api/v1/channels/") &&
          c.path.endsWith("/deactivate"),
      ),
    ).toHaveLength(2);

    // 2. Reactivate channels and invoke suspendHotel() -> sets SUSPENDED + calls cutoff
    const state2 = await store.getHotelState(owner.hotelId);
    state2.licenseStatus = "ACTIVE_AMC";
    state2.activeChannelIds = ["ch-agoda-3"];
    await store.saveHotelState(owner.hotelId, state2);

    const suspended = await suspendHotel(owner, {
      store,
      client,
      reason: "AMC non-payment past grace period",
    });

    expect(suspended.licenseStatus).toBe("SUSPENDED");
    expect(suspended.cutoffTriggered).toBe(true);
    expect(suspended.deactivatedChannelIds).toEqual(["ch-agoda-3"]);
    expect(suspended.reason).toBe("AMC non-payment past grace period");

    const finalState = await store.getHotelState(owner.hotelId);
    expect(finalState.licenseStatus).toBe("SUSPENDED");
    expect(finalState.activeChannelIds).toEqual([]);
    expect(finalState.suspendedAtUtc).not.toBeNull();
    expect(finalState.lastCutoffAtUtc).not.toBeNull();
  });

  it("verifies packages/db/migrations/ remains empty (only .gitkeep) and scripts/smoke-provision-staging.ts is valid & complete", () => {
    // 1. packages/db/migrations/ stays empty (only .gitkeep)
    const migrationsDir = path.join(REPO_ROOT, "packages", "db", "migrations");
    expect(fs.existsSync(migrationsDir)).toBe(true);
    const migrationEntries = fs
      .readdirSync(migrationsDir)
      .filter((entry) => entry !== ".gitkeep");
    expect(migrationEntries).toEqual([]);

    // 2. scripts/smoke-provision-staging.ts exists & covers full staging smoke flow
    const smokePath = path.join(
      REPO_ROOT,
      "scripts",
      "smoke-provision-staging.ts",
    );
    expect(fs.existsSync(smokePath)).toBe(true);

    const smokeSrc = fs.readFileSync(smokePath, "utf8");
    expect(smokeSrc).toContain("APP_ENV");
    expect(smokeSrc).toContain('"staging"');
    expect(smokeSrc).toContain("createChannexProperty");
    expect(smokeSrc).toContain("createChannexHotelPolicy");
    expect(smokeSrc).toContain("upsertChannexTax");
    expect(smokeSrc).toContain("upsertChannexTaxSet");
    expect(smokeSrc).toContain("upsertChannexRoomType");
    expect(smokeSrc).toContain("8-Bed Female Dorm");
    expect(smokeSrc).toContain('room_kind: "dorm"');
    expect(smokeSrc).toContain("upsertChannexRatePlan");
    expect(smokeSrc).toContain('rate_mode: "derived"');
    expect(smokeSrc).toContain("listChannexPropertyOptions");
    expect(smokeSrc).toContain("listChannexRoomTypeOptions");
    expect(smokeSrc).toContain("listChannexRatePlanOptions");
    expect(smokeSrc).toContain("deleteChannexProperty");

    // 3. Biome check on scripts/smoke-provision-staging.ts
    const biomeBin = path.join(
      REPO_ROOT,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "biome.cmd" : "biome",
    );
    const biomeRes = spawnSync(
      biomeBin,
      ["check", "scripts/smoke-provision-staging.ts"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        shell: process.platform === "win32",
      },
    );
    expect(
      biomeRes.status,
      `Biome failed on smoke script: ${biomeRes.stdout ?? ""}\n${biomeRes.stderr ?? ""}`,
    ).toBe(0);

    // 4. TypeScript typecheck on scripts/smoke-provision-staging.ts
    const tscBin = path.join(
      REPO_ROOT,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpDir = path.join(
      REPO_ROOT,
      "tests",
      "verification",
      `.tmp-smoke-tsc-${suffix}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });
    const tsconfigPath = path.join(tmpDir, "tsconfig.json");

    try {
      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            extends: "../../../tsconfig.base.json",
            compilerOptions: { noEmit: true },
            include: ["../../../scripts/smoke-provision-staging.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );
      const tscRes = spawnSync(tscBin, ["--noEmit", "-p", tsconfigPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        shell: process.platform === "win32",
      });
      expect(
        tscRes.status,
        `tsc failed on smoke script: ${tscRes.stdout ?? ""}\n${tscRes.stderr ?? ""}`,
      ).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
