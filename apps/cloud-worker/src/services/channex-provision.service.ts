import { randomUUID } from "node:crypto";
import {
  assertChannexResponseOk,
  buildLockedChannexPropertySettings,
  type ChannexHotelPolicyInput,
  type ChannexHttpClient,
  type ChannexParentTaxSetSnapshot,
  type ChannexPropertyInput,
  type ChannexRateMode,
  type ChannexRatePlanImmutableSnapshot,
  type ChannexRatePlanInput,
  type ChannexRoomKind,
  type ChannexRoomTypeInput,
  type ChannexSellMode,
  type ChannexTaxInput,
  type ChannexTaxLogic,
  type ChannexTaxSetInput,
  type ChannexTaxSetTaxItem,
  type ChannexTaxType,
  computeChannexSyncHash,
  createChannexHotelPolicy,
  createChannexProperty,
  deleteChannexRatePlan,
  deleteChannexRoomType,
  deleteChannexTax,
  deleteChannexTaxSet,
  extractChannexResourceId,
  syncEntityToChannex,
  updateChannexHotelPolicy,
  updateChannexProperty,
  upsertChannexRatePlan,
  upsertChannexRoomType,
  upsertChannexTax,
  upsertChannexTaxSet,
  validateChannexHotelPolicy,
  validateChannexProperty,
  validateChannexRatePlan,
  validateChannexRoomType,
  validateChannexTax,
  validateChannexTaxSet,
} from "@proffkit/channex-client";
import {
  AppError,
  ConflictError,
  type DormGender,
  ForbiddenError,
  type LicenseStatus,
  STAFF_ROLES,
  type StaffRole,
  type TenantContext,
  ValidationError,
} from "@proffkit/core";
import { canonicalizeJson, sha256Hex } from "@proffkit/core/server";

export const TAX_AUDIT_GENESIS_HASH = "0".repeat(64);
export const INITIAL_FULL_ARI_HORIZON_DAYS = 365 as const;

export interface AuditActorMetadata {
  userEmail?: string | null;
  ipAddress?: string | null;
}

export interface StoredPropertyState {
  channexPropertyId: string;
  syncHash: string;
  defaultTaxSetId: string | null;
  title: string;
  currency: string;
}

export interface StoredHotelPolicyState {
  channexPolicyId: string;
  syncHash: string;
}

export interface StoredTaxState {
  taxId: string;
  channexId: string | null;
  syncHash: string;
  title: string;
  logic: ChannexTaxLogic;
  type: ChannexTaxType;
  rate: string;
  currency: string | null;
  isInclusive: boolean;
  level: number;
  isZeroTax: boolean;
  taxZeroDisclaimerAccepted: boolean;
}

export interface StoredTaxSetState {
  taxSetId: string;
  channexId: string;
  syncHash: string;
  title: string;
  currency: string;
  taxes: ChannexTaxSetTaxItem[];
  associatedRatePlanIds?: string[];
  isDefault: boolean;
}

export interface StoredRoomTypeState {
  roomTypeId: string;
  channexId: string;
  syncHash: string;
  title: string;
  roomKind: ChannexRoomKind;
  occAdults: number;
  capacity: number | null;
  countOfRooms: number;
  dormGender: DormGender;
}

export interface StoredRatePlanState {
  ratePlanId: string;
  channexId: string;
  syncHash: string;
  title: string;
  roomTypeId: string;
  channexRoomTypeId: string;
  rateMode: ChannexRateMode;
  parentRatePlanId: string | null;
  channexParentRatePlanId: string | null;
  immutableSnapshot: ChannexRatePlanImmutableSnapshot;
}

export interface OutboxIntentRecord {
  readonly id: string;
  readonly hotelId: string;
  readonly type: "INITIAL_FULL_ARI";
  readonly channexPropertyId: string;
  readonly channexRatePlanIds: string[];
  readonly horizonDays: typeof INITIAL_FULL_ARI_HORIZON_DAYS;
  readonly createdAtUtc: string;
  readonly status: "PENDING" | "SENT";
}

export interface TaxAuditRecord {
  readonly prev_row_sha256: string;
  readonly row_sha256: string;
  readonly hotelId: string;
  readonly userId: string;
  readonly userEmail: string | null;
  readonly role: StaffRole;
  readonly ipAddress: string | null;
  readonly oldValue: Record<string, unknown> | null;
  readonly newValue: Record<string, unknown>;
  readonly createdAtUtc: string;
}

export interface HotelProvisionState {
  hotelId: string;
  channexGroupId: string | null;
  licenseStatus: LicenseStatus;
  suspendedAtUtc: string | null;
  suspensionReason: string | null;
  lastCutoffAtUtc: string | null;
  activeChannelIds: string[];
  property: StoredPropertyState | null;
  hotelPolicy: StoredHotelPolicyState | null;
  taxes: Map<string, StoredTaxState>;
  taxSets: Map<string, StoredTaxSetState>;
  roomTypes: Map<string, StoredRoomTypeState>;
  ratePlans: Map<string, StoredRatePlanState>;
}

/**
 * Persistence boundary for provisioning, tax audit chains, and outbox intents.
 * Swappable for Drizzle/PostgreSQL in Phase 2 with zero service rewrites.
 */
export interface ProvisionStateStore {
  getSharedGroupId(): Promise<string | null>;
  setSharedGroupId(groupId: string): Promise<void>;
  getHotelState(hotelId: string): Promise<HotelProvisionState>;
  saveHotelState(hotelId: string, state: HotelProvisionState): Promise<void>;
  appendTaxAuditRecord(hotelId: string, record: TaxAuditRecord): Promise<void>;
  listTaxAuditRecords(hotelId: string): Promise<TaxAuditRecord[]>;
  appendOutboxIntent(
    hotelId: string,
    intent: OutboxIntentRecord,
  ): Promise<void>;
  listOutboxIntents(hotelId: string): Promise<OutboxIntentRecord[]>;
}

function createEmptyHotelState(hotelId: string): HotelProvisionState {
  return {
    hotelId,
    channexGroupId: null,
    licenseStatus: "ACTIVE_YEAR1",
    suspendedAtUtc: null,
    suspensionReason: null,
    lastCutoffAtUtc: null,
    activeChannelIds: [],
    property: null,
    hotelPolicy: null,
    taxes: new Map(),
    taxSets: new Map(),
    roomTypes: new Map(),
    ratePlans: new Map(),
  };
}

export class InMemoryProvisionStateStore implements ProvisionStateStore {
  private sharedGroupId: string | null = null;
  private readonly hotels = new Map<string, HotelProvisionState>();
  private readonly taxAudits = new Map<string, TaxAuditRecord[]>();
  private readonly outboxIntents = new Map<string, OutboxIntentRecord[]>();

  async getSharedGroupId(): Promise<string | null> {
    return this.sharedGroupId;
  }

  async setSharedGroupId(groupId: string): Promise<void> {
    this.sharedGroupId = groupId;
  }

  async getHotelState(hotelId: string): Promise<HotelProvisionState> {
    const existing = this.hotels.get(hotelId);
    if (existing !== undefined) {
      return existing;
    }
    const fresh = createEmptyHotelState(hotelId);
    this.hotels.set(hotelId, fresh);
    return fresh;
  }

  async saveHotelState(
    hotelId: string,
    state: HotelProvisionState,
  ): Promise<void> {
    this.hotels.set(hotelId, state);
  }

  async appendTaxAuditRecord(
    hotelId: string,
    record: TaxAuditRecord,
  ): Promise<void> {
    const chain = this.taxAudits.get(hotelId);
    if (chain !== undefined) {
      chain.push(record);
    } else {
      this.taxAudits.set(hotelId, [record]);
    }
  }

  async listTaxAuditRecords(hotelId: string): Promise<TaxAuditRecord[]> {
    return [...(this.taxAudits.get(hotelId) ?? [])];
  }

  async appendOutboxIntent(
    hotelId: string,
    intent: OutboxIntentRecord,
  ): Promise<void> {
    const list = this.outboxIntents.get(hotelId);
    if (list !== undefined) {
      list.push(intent);
    } else {
      this.outboxIntents.set(hotelId, [intent]);
    }
  }

  async listOutboxIntents(hotelId: string): Promise<OutboxIntentRecord[]> {
    return [...(this.outboxIntents.get(hotelId) ?? [])];
  }
}

export interface ProvisionTaxInput {
  taxId: string;
  title: string;
  logic: ChannexTaxLogic;
  type: ChannexTaxType;
  rate: string;
  currency: string | null;
  is_inclusive: boolean;
  level: number;
  applicable_date_ranges?: Array<{ after: string; before: string }>;
  skip_nights?: number | null;
  max_nights?: number | null;
  taxZeroDisclaimerAccepted?: boolean;
}

export type ProvisionTaxSetMemberInput =
  | { taxId: string; level: number }
  | { id: string; level: number };

export interface ProvisionTaxSetInput {
  taxSetId: string;
  title: string;
  currency: string;
  taxes: ProvisionTaxSetMemberInput[];
  associated_rate_plan_ids?: string[];
  isDefault?: boolean;
}

export interface ProvisionRoomTypeInput
  extends Omit<ChannexRoomTypeInput, "property_id"> {
  roomTypeId: string;
  property_id?: string;
}

export interface ProvisionRatePlanInput {
  ratePlanId: string;
  roomTypeId: string;
  title: string;
  sell_mode: ChannexSellMode;
  rate_mode: ChannexRateMode;
  currency: string;
  parentRatePlanId?: string | null;
  taxSetId?: string | null;
  meal_type?: string | null;
  children_fee?: string | null;
  infant_fee?: string | null;
  options: ChannexRatePlanInput["options"];
}

export interface ProvisionHotelInput {
  property: ChannexPropertyInput;
  hotelPolicy?: Omit<ChannexHotelPolicyInput, "property_id"> & {
    property_id?: string;
  };
  taxes?: ProvisionTaxInput[];
  taxSets?: ProvisionTaxSetInput[];
  roomTypes?: ProvisionRoomTypeInput[];
  ratePlans?: ProvisionRatePlanInput[];
  forceInitialAri?: boolean;
}

export interface SyncActionSummary {
  readonly action: "created" | "updated" | "skipped" | "local_only";
  readonly channexId: string | null;
  readonly syncHash: string;
}

export interface ProvisionHotelResult {
  readonly hotelId: string;
  readonly channexGroupId: string;
  readonly property: SyncActionSummary & { readonly channexId: string };
  readonly hotelPolicy:
    | (SyncActionSummary & {
        readonly channexId: string;
      })
    | null;
  readonly taxes: Array<
    SyncActionSummary & { readonly taxId: string; readonly isZeroTax: boolean }
  >;
  readonly taxSets: Array<
    SyncActionSummary & {
      readonly taxSetId: string;
      readonly channexId: string;
      readonly isDefault: boolean;
    }
  >;
  readonly roomTypes: Array<
    SyncActionSummary & {
      readonly roomTypeId: string;
      readonly channexId: string;
    }
  >;
  readonly ratePlans: Array<
    SyncActionSummary & {
      readonly ratePlanId: string;
      readonly channexId: string;
      readonly parentRatePlanId: string | null;
    }
  >;
  readonly outboxIntent: OutboxIntentRecord | null;
  readonly stepsExecuted: string[];
}

export interface SaveTaxRuleResult {
  readonly tax: StoredTaxState;
  readonly action: "created" | "updated" | "skipped" | "local_only";
  readonly auditRecord: TaxAuditRecord | null;
}

export interface DeleteEntityOptions {
  force?: boolean;
}

export interface DeleteRoomTypeResult {
  readonly deleted: true;
  readonly roomTypeId: string;
  readonly channexRoomTypeId: string;
}

export interface DeleteRatePlanResult {
  readonly deleted: true;
  readonly ratePlanId: string;
  readonly channexRatePlanId: string;
}

export interface DeleteTaxResult {
  readonly deleted: true;
  readonly taxId: string;
  readonly channexTaxId: string | null;
  readonly updatedTaxSetIds: string[];
}

export interface DeleteTaxSetResult {
  readonly deleted: true;
  readonly taxSetId: string;
  readonly channexTaxSetId: string;
}

export interface ChannexProvisionServiceOptions {
  now?: () => Date;
}

/**
 * Validates that a mandatory 4-field `TenantContext` is well-formed at runtime.
 */
export function assertTenantContext(ctx: TenantContext): void {
  if (ctx === null || typeof ctx !== "object") {
    throw new ValidationError("TenantContext is required", {
      tenant: ["Valid 4-field TenantContext is required"],
    });
  }
  if (typeof ctx.hotelId !== "string" || ctx.hotelId.trim().length === 0) {
    throw new ValidationError("TenantContext.hotelId must be non-empty", {
      hotelId: ["hotelId must be a non-empty string"],
    });
  }
  if (typeof ctx.userId !== "string" || ctx.userId.trim().length === 0) {
    throw new ValidationError("TenantContext.userId must be non-empty", {
      userId: ["userId must be a non-empty string"],
    });
  }
  if (!STAFF_ROLES.includes(ctx.role)) {
    throw new ForbiddenError("Invalid staff role in TenantContext", {
      role: [`Role must be one of: ${STAFF_ROLES.join(", ")}`],
    });
  }
  if (!Number.isSafeInteger(ctx.sessionVersion) || ctx.sessionVersion < 0) {
    throw new ValidationError(
      "TenantContext.sessionVersion must be a non-negative integer",
      {
        sessionVersion: ["sessionVersion must be a non-negative safe integer"],
      },
    );
  }
}

/**
 * Enforces strict RBAC for provisioning, deletes, tax mutations, and billing cutoffs:
 * - `RECEPTIONIST` -> ALWAYS 403 `ForbiddenError`
 * - `requireOwner: true` (e.g., destructive `force: true`) -> STRICTLY `OWNER`-only (`MANAGER` -> 403)
 * - Otherwise `OWNER` and `MANAGER` are permitted.
 */
export function assertProvisionAuthority(
  ctx: TenantContext,
  options?: { requireOwner?: boolean; actionLabel?: string },
): void {
  assertTenantContext(ctx);
  const action = options?.actionLabel ?? "this provisioning operation";

  if (ctx.role === "RECEPTIONIST") {
    throw new ForbiddenError(
      `RECEPTIONIST role is forbidden from executing ${action}`,
      { role: ["OWNER or MANAGER role is required"] },
    );
  }

  if (options?.requireOwner === true && ctx.role !== "OWNER") {
    throw new ForbiddenError(
      `Destructive force operation (${action}) strictly requires OWNER role`,
      { role: ["OWNER role is required for force=true operations"] },
    );
  }
}

const ZERO_DECIMAL_PATTERN = /^0+(?:\.0+)?$/;
const NON_NEGATIVE_DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

function isZeroTaxRate(rate: string): boolean {
  return ZERO_DECIMAL_PATTERN.test(rate.trim());
}

/**
 * Computes the deterministic SHA-256 hex digest for a `TaxAuditRecord` payload.
 */
export function computeTaxAuditRowHash(
  payload: Omit<TaxAuditRecord, "row_sha256">,
): string {
  const canonical = canonicalizeJson(payload);
  return sha256Hex(canonical);
}

/**
 * Verifies an append-only tax audit hash chain end-to-end:
 * - Row 0 must link to `TAX_AUDIT_GENESIS_HASH` (`"0".repeat(64)`).
 * - Each row `i > 0` must have `prev_row_sha256 === records[i - 1].row_sha256`.
 * - Every row's `row_sha256` must strictly equal its recomputed SHA-256 digest.
 */
export function verifyTaxAuditChain(
  records: ReadonlyArray<TaxAuditRecord>,
): boolean {
  let expectedPrev = TAX_AUDIT_GENESIS_HASH;
  for (const record of records) {
    if (record.prev_row_sha256 !== expectedPrev) {
      return false;
    }
    const recomputed = computeTaxAuditRowHash({
      prev_row_sha256: record.prev_row_sha256,
      hotelId: record.hotelId,
      userId: record.userId,
      userEmail: record.userEmail,
      role: record.role,
      ipAddress: record.ipAddress,
      oldValue: record.oldValue,
      newValue: record.newValue,
      createdAtUtc: record.createdAtUtc,
    });
    if (record.row_sha256 !== recomputed) {
      return false;
    }
    expectedPrev = record.row_sha256;
  }
  return true;
}

function toTaxAuditSnapshot(tax: StoredTaxState): Record<string, unknown> {
  return {
    taxId: tax.taxId,
    channexId: tax.channexId,
    title: tax.title,
    logic: tax.logic,
    type: tax.type,
    rate: tax.rate,
    currency: tax.currency,
    isInclusive: tax.isInclusive,
    level: tax.level,
    isZeroTax: tax.isZeroTax,
    taxZeroDisclaimerAccepted: tax.taxZeroDisclaimerAccepted,
  };
}

function buildEffectiveClientWithGroup(
  client: ChannexHttpClient,
  groupId: string,
): ChannexHttpClient {
  if (client.config.defaultGroupId === groupId) {
    return client;
  }
  return {
    config: {
      ...client.config,
      defaultGroupId: groupId,
    },
    request: client.request.bind(client),
    get: client.get.bind(client),
    post: client.post.bind(client),
    put: client.put.bind(client),
    delete: client.delete.bind(client),
  };
}

/**
 * Topologically orders Rate Plans so Base manual parent plans are ALWAYS
 * provisioned strictly before derived/cascade child plans.
 */
function orderRatePlansParentsFirst(
  plans: ReadonlyArray<ProvisionRatePlanInput>,
  existingRatePlanIds: ReadonlySet<string>,
): ProvisionRatePlanInput[] {
  const ordered: ProvisionRatePlanInput[] = [];
  const basePlans: ProvisionRatePlanInput[] = [];
  const childPlans: ProvisionRatePlanInput[] = [];

  for (const plan of plans) {
    if (
      plan.parentRatePlanId === undefined ||
      plan.parentRatePlanId === null ||
      plan.parentRatePlanId.trim().length === 0
    ) {
      basePlans.push(plan);
    } else {
      childPlans.push(plan);
    }
  }

  const resolvedIds = new Set<string>(existingRatePlanIds);
  for (const base of basePlans) {
    ordered.push(base);
    resolvedIds.add(base.ratePlanId);
  }

  let remaining = [...childPlans];
  while (remaining.length > 0) {
    const nextRemaining: ProvisionRatePlanInput[] = [];
    let progressed = false;

    for (const child of remaining) {
      const parentId = child.parentRatePlanId;
      if (
        parentId !== undefined &&
        parentId !== null &&
        resolvedIds.has(parentId)
      ) {
        ordered.push(child);
        resolvedIds.add(child.ratePlanId);
        progressed = true;
      } else {
        nextRemaining.push(child);
      }
    }

    if (!progressed) {
      const missingParents = nextRemaining
        .map((p) => `${p.ratePlanId}->${String(p.parentRatePlanId)}`)
        .join(", ");
      throw new ValidationError(
        "Unresolvable or cyclic parentRatePlanId in rate plan provisioning batch",
        {
          ratePlans: [
            `Parent rate plans must exist before derived/cascade children: ${missingParents}`,
          ],
        },
      );
    }

    remaining = nextRemaining;
  }

  return ordered;
}

export class ChannexProvisionService {
  private readonly now: () => Date;

  constructor(
    private readonly client: ChannexHttpClient,
    private readonly store: ProvisionStateStore = new InMemoryProvisionStateStore(),
    options?: ChannexProvisionServiceOptions,
  ) {
    this.now = options?.now ?? (() => new Date());
  }

  getStateStore(): ProvisionStateStore {
    return this.store;
  }

  getChannexClient(): ChannexHttpClient {
    return this.client;
  }

  /**
   * 7-Step Stepping-Stone Orchestrator:
   * 1. Resolve/ensure shared Channex Group (`PROFFKIT_DEFAULT_CHANNEX_GROUP_ID`, POST /groups at most once)
   * 2. Provision Property (hash-gated, locked settings)
   * 3. Provision Hotel Policy + immediate back-link `PUT /api/v1/properties/{id}` (hash-gated)
   * 4. Provision Taxes (3-Layer Zero-Tax Legal Shield + hash-chained audit) & Tax Sets (track defaultTaxSetId)
   * 5. Provision Room Types / Gendered Dorms (`codes: { pms }`, hash-gated)
   * 6. Provision Rate Plans (Base manual parents FIRST, derived/cascade children SECOND; immutability + hash-gated)
   * 7. Emit `INITIAL_FULL_ARI` 365-day outbox intent whenever new Rate Plans are created
   */
  async provisionHotel(
    ctx: TenantContext,
    input: ProvisionHotelInput,
    auditMeta?: AuditActorMetadata,
  ): Promise<ProvisionHotelResult> {
    assertProvisionAuthority(ctx, { actionLabel: "provisionHotel" });

    const stepsExecuted: string[] = [];
    const state = await this.store.getHotelState(ctx.hotelId);

    // Step 1: Shared Channex Group
    const groupId = await this.resolveSharedGroupId();
    state.channexGroupId = groupId;
    stepsExecuted.push("1:group");
    const effectiveClient = buildEffectiveClientWithGroup(this.client, groupId);

    // Step 2: Property (hash-gated; normalize without group_id/hotel_policy_id so POST vs PUT & back-link stay stable)
    const validatedProperty = validateChannexProperty(input.property);
    const propertyMinPrice =
      validatedProperty.min_price ?? validatedProperty.settings?.min_price;
    const propertyMaxPrice =
      validatedProperty.max_price ?? validatedProperty.settings?.max_price;
    const propertyHashPayload = {
      title: validatedProperty.title,
      property_type: validatedProperty.property_type,
      currency: validatedProperty.currency,
      email: validatedProperty.email,
      phone: validatedProperty.phone,
      address: validatedProperty.address,
      city: validatedProperty.city,
      state: validatedProperty.state,
      zip_code: validatedProperty.zip_code,
      country: validatedProperty.country,
      timezone: validatedProperty.timezone,
      latitude: validatedProperty.latitude,
      longitude: validatedProperty.longitude,
      ...(validatedProperty.website !== undefined
        ? { website: validatedProperty.website }
        : {}),
      settings: buildLockedChannexPropertySettings({
        ...(propertyMinPrice !== undefined
          ? { min_price: propertyMinPrice }
          : {}),
        ...(propertyMaxPrice !== undefined
          ? { max_price: propertyMaxPrice }
          : {}),
      }),
    };

    const propSync = await syncEntityToChannex({
      existingId: state.property?.channexPropertyId,
      existingSyncHash: state.property?.syncHash,
      payload: propertyHashPayload,
      create: async () => {
        const res = await createChannexProperty(
          effectiveClient,
          input.property,
        );
        return { id: res.id, response: res };
      },
      update: async (existingId) => {
        const res = await updateChannexProperty(
          effectiveClient,
          existingId,
          input.property,
        );
        return { id: res.id, response: res };
      },
    });

    const channexPropertyId = propSync.id;
    state.property = {
      channexPropertyId,
      syncHash: propSync.syncHash,
      defaultTaxSetId: state.property?.defaultTaxSetId ?? null,
      title: validatedProperty.title,
      currency: validatedProperty.currency,
    };
    stepsExecuted.push("2:property");

    // Step 3: Hotel Policy + Immediate Back-link
    let policySummary:
      | (SyncActionSummary & { readonly channexId: string })
      | null = null;
    if (input.hotelPolicy !== undefined) {
      const policyInput = {
        ...input.hotelPolicy,
        property_id: channexPropertyId,
      };
      const validatedPolicy = validateChannexHotelPolicy(policyInput);

      const policySync = await syncEntityToChannex({
        existingId: state.hotelPolicy?.channexPolicyId,
        existingSyncHash: state.hotelPolicy?.syncHash,
        payload: validatedPolicy,
        create: async () => {
          const res = await createChannexHotelPolicy(
            effectiveClient,
            policyInput,
          );
          return { id: res.id, response: res };
        },
        update: async (existingId) => {
          const res = await updateChannexHotelPolicy(
            effectiveClient,
            existingId,
            policyInput,
          );
          return { id: res.id, response: res };
        },
      });

      state.hotelPolicy = {
        channexPolicyId: policySync.id,
        syncHash: policySync.syncHash,
      };
      policySummary = {
        action: policySync.action,
        channexId: policySync.id,
        syncHash: policySync.syncHash,
      };
    }
    stepsExecuted.push("3:hotel_policy");

    // Step 4: Taxes (Zero-Tax Legal Shield + Audit Chain) & Tax Sets
    const taxResults: Array<
      SyncActionSummary & {
        readonly taxId: string;
        readonly isZeroTax: boolean;
      }
    > = [];
    for (const taxInput of input.taxes ?? []) {
      const saved = await this.saveTaxInternal(
        ctx,
        state,
        effectiveClient,
        channexPropertyId,
        taxInput,
        auditMeta,
      );
      taxResults.push({
        taxId: saved.tax.taxId,
        action: saved.action,
        channexId: saved.tax.channexId,
        syncHash: saved.tax.syncHash,
        isZeroTax: saved.tax.isZeroTax,
      });
    }

    const taxSetResults: Array<
      SyncActionSummary & {
        readonly taxSetId: string;
        readonly channexId: string;
        readonly isDefault: boolean;
      }
    > = [];
    for (const taxSetInput of input.taxSets ?? []) {
      const resolvedMembers: ChannexTaxSetTaxItem[] = [];
      for (const member of taxSetInput.taxes) {
        if ("taxId" in member) {
          const storedTax = state.taxes.get(member.taxId);
          if (storedTax === undefined) {
            throw new ValidationError(
              `Unknown taxId "${member.taxId}" referenced by tax set "${taxSetInput.taxSetId}"`,
              {
                taxSets: [
                  `Tax "${member.taxId}" must be provisioned before referencing it in a tax set`,
                ],
              },
            );
          }
          if (storedTax.channexId !== null) {
            resolvedMembers.push({
              id: storedTax.channexId,
              level: member.level,
            });
          }
        } else {
          resolvedMembers.push({
            id: member.id,
            level: member.level,
          });
        }
      }

      const taxSetPayload: ChannexTaxSetInput = {
        property_id: channexPropertyId,
        title: taxSetInput.title,
        currency: taxSetInput.currency,
        taxes: resolvedMembers,
        ...(taxSetInput.associated_rate_plan_ids !== undefined
          ? { associated_rate_plan_ids: taxSetInput.associated_rate_plan_ids }
          : {}),
      };
      const validatedTaxSet = validateChannexTaxSet(taxSetPayload);
      const existingTaxSet = state.taxSets.get(taxSetInput.taxSetId);

      const taxSetSync = await syncEntityToChannex({
        existingId: existingTaxSet?.channexId,
        existingSyncHash: existingTaxSet?.syncHash,
        payload: validatedTaxSet,
        create: async () => {
          const res = await upsertChannexTaxSet(
            effectiveClient,
            taxSetPayload,
            null,
          );
          return { id: res.id, response: res };
        },
        update: async (existingId) => {
          const res = await upsertChannexTaxSet(
            effectiveClient,
            taxSetPayload,
            existingId,
          );
          return { id: res.id, response: res };
        },
      });

      const isDefault =
        taxSetInput.isDefault === true ||
        state.property.defaultTaxSetId === null ||
        state.property.defaultTaxSetId === taxSetSync.id;

      if (isDefault) {
        state.property.defaultTaxSetId = taxSetSync.id;
      }

      state.taxSets.set(taxSetInput.taxSetId, {
        taxSetId: taxSetInput.taxSetId,
        channexId: taxSetSync.id,
        syncHash: taxSetSync.syncHash,
        title: validatedTaxSet.title,
        currency: validatedTaxSet.currency,
        taxes: validatedTaxSet.taxes,
        ...(validatedTaxSet.associated_rate_plan_ids !== undefined
          ? { associatedRatePlanIds: validatedTaxSet.associated_rate_plan_ids }
          : {}),
        isDefault,
      });

      taxSetResults.push({
        taxSetId: taxSetInput.taxSetId,
        action: taxSetSync.action,
        channexId: taxSetSync.id,
        syncHash: taxSetSync.syncHash,
        isDefault,
      });
    }
    stepsExecuted.push("4:taxes_and_tax_sets");

    // Step 5: Room Types / Gendered Dorms
    const roomTypeResults: Array<
      SyncActionSummary & {
        readonly roomTypeId: string;
        readonly channexId: string;
      }
    > = [];
    for (const roomInput of input.roomTypes ?? []) {
      const channexRoomInput: ChannexRoomTypeInput = {
        ...roomInput,
        property_id: channexPropertyId,
        pmsRoomTypeId: roomInput.roomTypeId,
      };
      const validatedRoom = validateChannexRoomType(channexRoomInput);
      const roomHashPayload = {
        property_id: channexPropertyId,
        title: validatedRoom.title,
        room_kind: validatedRoom.room_kind,
        count_of_rooms: validatedRoom.count_of_rooms,
        occ_adults: validatedRoom.occ_adults,
        occ_children: validatedRoom.occ_children,
        occ_infants: validatedRoom.occ_infants,
        ...(validatedRoom.default_occupancy !== undefined
          ? { default_occupancy: validatedRoom.default_occupancy }
          : {}),
        ...(validatedRoom.capacity !== undefined
          ? { capacity: validatedRoom.capacity }
          : {}),
        codes: {
          ...validatedRoom.codes,
          pms: roomInput.roomTypeId,
        },
      };

      const existingRoom = state.roomTypes.get(roomInput.roomTypeId);
      const roomSync = await syncEntityToChannex({
        existingId: existingRoom?.channexId,
        existingSyncHash: existingRoom?.syncHash,
        payload: roomHashPayload,
        create: async () => {
          const res = await upsertChannexRoomType(
            effectiveClient,
            channexRoomInput,
            null,
          );
          return { id: res.id, response: res };
        },
        update: async (existingId) => {
          const res = await upsertChannexRoomType(
            effectiveClient,
            channexRoomInput,
            existingId,
          );
          return { id: res.id, response: res };
        },
      });

      state.roomTypes.set(roomInput.roomTypeId, {
        roomTypeId: roomInput.roomTypeId,
        channexId: roomSync.id,
        syncHash: roomSync.syncHash,
        title: validatedRoom.title,
        roomKind: validatedRoom.room_kind,
        occAdults: validatedRoom.occ_adults,
        capacity: validatedRoom.capacity ?? null,
        countOfRooms: validatedRoom.count_of_rooms,
        dormGender: validatedRoom.dorm_gender ?? null,
      });

      roomTypeResults.push({
        roomTypeId: roomInput.roomTypeId,
        action: roomSync.action,
        channexId: roomSync.id,
        syncHash: roomSync.syncHash,
      });
    }
    stepsExecuted.push("5:room_types");

    // Step 6: Rate Plans — Base manual parents FIRST, derived/cascade children SECOND
    const orderedRatePlans = orderRatePlansParentsFirst(
      input.ratePlans ?? [],
      new Set(state.ratePlans.keys()),
    );
    const ratePlanResults: Array<
      SyncActionSummary & {
        readonly ratePlanId: string;
        readonly channexId: string;
        readonly parentRatePlanId: string | null;
      }
    > = [];
    const newlyCreatedRatePlanIds: string[] = [];

    for (const planInput of orderedRatePlans) {
      const room = state.roomTypes.get(planInput.roomTypeId);
      if (room === undefined) {
        throw new ValidationError(
          `Unknown roomTypeId "${planInput.roomTypeId}" referenced by rate plan "${planInput.ratePlanId}"`,
          {
            roomTypeId: [
              `Room type "${planInput.roomTypeId}" must be provisioned before rate plans`,
            ],
          },
        );
      }

      let channexParentRatePlanId: string | null = null;
      if (
        planInput.parentRatePlanId !== undefined &&
        planInput.parentRatePlanId !== null
      ) {
        const parentPlan = state.ratePlans.get(planInput.parentRatePlanId);
        if (parentPlan === undefined) {
          throw new ValidationError(
            `Parent rate plan "${planInput.parentRatePlanId}" not found for "${planInput.ratePlanId}"`,
            {
              parentRatePlanId: [
                `Parent rate plan "${planInput.parentRatePlanId}" must be provisioned first`,
              ],
            },
          );
        }
        channexParentRatePlanId = parentPlan.channexId;
      }

      let channexTaxSetId: string | null | undefined;
      if (planInput.taxSetId !== undefined) {
        if (planInput.taxSetId === null) {
          channexTaxSetId = null;
        } else {
          const ts = state.taxSets.get(planInput.taxSetId);
          if (ts === undefined) {
            throw new ValidationError(
              `Unknown taxSetId "${planInput.taxSetId}" referenced by rate plan "${planInput.ratePlanId}"`,
              {
                taxSetId: [
                  `Tax set "${planInput.taxSetId}" must be provisioned before referencing it in a rate plan`,
                ],
              },
            );
          }
          channexTaxSetId = ts.channexId;
        }
      }

      const rpInput: ChannexRatePlanInput = {
        title: planInput.title,
        property_id: channexPropertyId,
        room_type_id: room.channexId,
        sell_mode: planInput.sell_mode,
        rate_mode: planInput.rate_mode,
        currency: planInput.currency,
        ...(channexParentRatePlanId !== null
          ? { parent_rate_plan_id: channexParentRatePlanId }
          : {}),
        ...(channexTaxSetId !== undefined
          ? { tax_set_id: channexTaxSetId }
          : {}),
        ...(planInput.meal_type !== undefined
          ? { meal_type: planInput.meal_type }
          : {}),
        ...(planInput.children_fee !== undefined
          ? { children_fee: planInput.children_fee }
          : {}),
        ...(planInput.infant_fee !== undefined
          ? { infant_fee: planInput.infant_fee }
          : {}),
        options: planInput.options,
      };

      const validatedRp = validateChannexRatePlan(rpInput, {
        occAdults: room.occAdults,
      });
      const existingPlan = state.ratePlans.get(planInput.ratePlanId);

      const rpSync = await syncEntityToChannex({
        existingId: existingPlan?.channexId,
        existingSyncHash: existingPlan?.syncHash,
        payload: validatedRp,
        create: async () => {
          const res = await upsertChannexRatePlan(
            effectiveClient,
            rpInput,
            null,
            { occAdults: room.occAdults },
          );
          return { id: res.id, response: res };
        },
        update: async (existingId) => {
          if (existingPlan === undefined) {
            throw new AppError(
              500,
              "INTERNAL_STATE_ERROR",
              "Missing existing rate plan snapshot for update",
            );
          }
          const res = await upsertChannexRatePlan(
            effectiveClient,
            rpInput,
            {
              id: existingId,
              immutableSnapshot: existingPlan.immutableSnapshot,
              occAdults: room.occAdults,
            },
            { occAdults: room.occAdults },
          );
          return { id: res.id, response: res };
        },
      });

      if (rpSync.action === "created") {
        newlyCreatedRatePlanIds.push(rpSync.id);
      }

      const immutableSnapshot: ChannexRatePlanImmutableSnapshot = {
        property_id: channexPropertyId,
        room_type_id: room.channexId,
        sell_mode: validatedRp.sell_mode,
        currency: validatedRp.currency,
        options: validatedRp.options.map((opt) => ({
          occupancy: opt.occupancy,
        })),
      };

      state.ratePlans.set(planInput.ratePlanId, {
        ratePlanId: planInput.ratePlanId,
        channexId: rpSync.id,
        syncHash: rpSync.syncHash,
        title: validatedRp.title,
        roomTypeId: planInput.roomTypeId,
        channexRoomTypeId: room.channexId,
        rateMode: validatedRp.rate_mode,
        parentRatePlanId: planInput.parentRatePlanId ?? null,
        channexParentRatePlanId,
        immutableSnapshot,
      });

      ratePlanResults.push({
        ratePlanId: planInput.ratePlanId,
        action: rpSync.action,
        channexId: rpSync.id,
        syncHash: rpSync.syncHash,
        parentRatePlanId: planInput.parentRatePlanId ?? null,
      });
    }
    stepsExecuted.push("6:rate_plans");

    // Step 7: Emit INITIAL_FULL_ARI 365-day outbox intent when new rate plans were created
    let outboxIntent: OutboxIntentRecord | null = null;
    if (newlyCreatedRatePlanIds.length > 0 || input.forceInitialAri === true) {
      const targetRatePlanIds =
        newlyCreatedRatePlanIds.length > 0
          ? newlyCreatedRatePlanIds
          : [...state.ratePlans.values()].map((rp) => rp.channexId);

      outboxIntent = {
        id: randomUUID(),
        hotelId: ctx.hotelId,
        type: "INITIAL_FULL_ARI",
        channexPropertyId,
        channexRatePlanIds: targetRatePlanIds,
        horizonDays: INITIAL_FULL_ARI_HORIZON_DAYS,
        createdAtUtc: this.now().toISOString(),
        status: "PENDING",
      };
      await this.store.appendOutboxIntent(ctx.hotelId, outboxIntent);
    }
    stepsExecuted.push("7:initial_full_ari_outbox");

    await this.store.saveHotelState(ctx.hotelId, state);

    return {
      hotelId: ctx.hotelId,
      channexGroupId: groupId,
      property: {
        action: propSync.action,
        channexId: channexPropertyId,
        syncHash: propSync.syncHash,
      },
      hotelPolicy: policySummary,
      taxes: taxResults,
      taxSets: taxSetResults,
      roomTypes: roomTypeResults,
      ratePlans: ratePlanResults,
      outboxIntent,
      stepsExecuted,
    };
  }

  /**
   * Saves or updates a tax rule with the 3-Layer Zero-Tax Legal Shield and
   * append-only SHA-256 hash-chained audit logging.
   */
  async saveTaxRule(
    ctx: TenantContext,
    input: ProvisionTaxInput,
    auditMeta?: AuditActorMetadata,
  ): Promise<SaveTaxRuleResult> {
    assertProvisionAuthority(ctx, { actionLabel: "saveTaxRule" });

    const state = await this.store.getHotelState(ctx.hotelId);
    const channexPropertyId = state.property?.channexPropertyId ?? null;

    const result = await this.saveTaxInternal(
      ctx,
      state,
      this.client,
      channexPropertyId,
      input,
      auditMeta,
    );

    await this.store.saveHotelState(ctx.hotelId, state);
    return result;
  }

  /**
   * Safe delete for a Room Type:
   * - Enforces RBAC (`RECEPTIONIST` -> 403; `force: true` -> STRICTLY `OWNER`-only, `MANAGER` -> 403)
   * - Deletes in Channex FIRST; if Channex rejects (e.g., 422 mapped -> 409 `ConflictError`),
   *   local `ProvisionStateStore` remains completely untouched.
   */
  async deleteRoomType(
    ctx: TenantContext,
    roomTypeId: string,
    options?: DeleteEntityOptions,
  ): Promise<DeleteRoomTypeResult> {
    const isForce = options?.force === true;
    assertProvisionAuthority(ctx, {
      requireOwner: isForce,
      actionLabel: isForce ? "deleteRoomType(force=true)" : "deleteRoomType",
    });

    const state = await this.store.getHotelState(ctx.hotelId);
    const target = this.findStoredRoomType(state, roomTypeId);
    if (target === undefined) {
      throw new AppError(
        404,
        "NOT_FOUND",
        `Room type "${roomTypeId}" not found for hotel "${ctx.hotelId}"`,
      );
    }

    // Channex FIRST — throws ConflictError (409) on Channex 422 without touching local state
    await deleteChannexRoomType(this.client, target.channexId, {
      force: isForce,
    });

    // Local state SECOND — only mutated after Channex confirms deletion
    state.roomTypes.delete(target.roomTypeId);
    await this.store.saveHotelState(ctx.hotelId, state);

    return {
      deleted: true,
      roomTypeId: target.roomTypeId,
      channexRoomTypeId: target.channexId,
    };
  }

  /**
   * Safe delete for a Rate Plan:
   * - Enforces RBAC (`RECEPTIONIST` -> 403; `force: true` -> STRICTLY `OWNER`-only, `MANAGER` -> 403)
   * - FIRST checks if any active child Rate Plans reference this parent (`parentRatePlanId`);
   *   if so, throws `ConflictError` (409) with 0 HTTP fetches!
   * - Deletes in Channex FIRST; ONLY on success deletes from local `ProvisionStateStore`.
   */
  async deleteRatePlan(
    ctx: TenantContext,
    ratePlanId: string,
    options?: DeleteEntityOptions,
  ): Promise<DeleteRatePlanResult> {
    const isForce = options?.force === true;
    assertProvisionAuthority(ctx, {
      requireOwner: isForce,
      actionLabel: isForce ? "deleteRatePlan(force=true)" : "deleteRatePlan",
    });

    const state = await this.store.getHotelState(ctx.hotelId);
    const target = this.findStoredRatePlan(state, ratePlanId);

    // Check active child rate plans referencing this parent (0 fetches on conflict)
    const activeChildren: string[] = [];
    for (const candidate of state.ratePlans.values()) {
      const matchesLocalParent =
        candidate.parentRatePlanId === ratePlanId ||
        (target !== undefined &&
          candidate.parentRatePlanId === target.ratePlanId);
      const matchesChannexParent =
        target !== undefined &&
        candidate.channexParentRatePlanId === target.channexId;

      if (matchesLocalParent || matchesChannexParent) {
        activeChildren.push(candidate.ratePlanId);
      }
    }

    if (activeChildren.length > 0) {
      throw new ConflictError(
        `Cannot delete base rate plan "${ratePlanId}": active derived/cascade child rate plans still reference it`,
        {
          ratePlanId: [
            `Delete or detach child rate plans first: ${activeChildren.join(", ")}`,
          ],
        },
        "RATE_PLAN_HAS_ACTIVE_CHILDREN",
      );
    }

    if (target === undefined) {
      throw new AppError(
        404,
        "NOT_FOUND",
        `Rate plan "${ratePlanId}" not found for hotel "${ctx.hotelId}"`,
      );
    }

    // Channex FIRST — throws ConflictError (409) on Channex 422 without touching local state
    await deleteChannexRatePlan(this.client, target.channexId, {
      force: isForce,
    });

    // Local state SECOND
    state.ratePlans.delete(target.ratePlanId);
    await this.store.saveHotelState(ctx.hotelId, state);

    return {
      deleted: true,
      ratePlanId: target.ratePlanId,
      channexRatePlanId: target.channexId,
    };
  }

  /**
   * Safe delete for a Tax:
   * - Detaches from all referencing parent Tax Sets via PUT before DELETE in Channex
   * - Removes from local `ProvisionStateStore` ONLY after Channex succeeds.
   */
  async deleteTax(ctx: TenantContext, taxId: string): Promise<DeleteTaxResult> {
    assertProvisionAuthority(ctx, { actionLabel: "deleteTax" });

    const state = await this.store.getHotelState(ctx.hotelId);
    const target = this.findStoredTax(state, taxId);
    if (target === undefined) {
      throw new AppError(
        404,
        "NOT_FOUND",
        `Tax "${taxId}" not found for hotel "${ctx.hotelId}"`,
      );
    }

    let updatedTaxSetIds: string[] = [];

    if (target.channexId !== null) {
      const parentSnapshots: ChannexParentTaxSetSnapshot[] = [];
      for (const ts of state.taxSets.values()) {
        if (ts.taxes.some((item) => item.id === target.channexId)) {
          parentSnapshots.push({
            id: ts.channexId,
            ...(state.property?.channexPropertyId !== undefined
              ? { property_id: state.property.channexPropertyId }
              : {}),
            title: ts.title,
            currency: ts.currency,
            taxes: ts.taxes,
            ...(ts.associatedRatePlanIds !== undefined
              ? { associated_rate_plan_ids: ts.associatedRatePlanIds }
              : {}),
          });
        }
      }

      const deleted = await deleteChannexTax(
        this.client,
        target.channexId,
        parentSnapshots,
      );
      updatedTaxSetIds = deleted.updatedTaxSetIds;

      // Update local parent tax set snapshots only after Channex succeeded
      for (const ts of state.taxSets.values()) {
        if (deleted.updatedTaxSetIds.includes(ts.channexId)) {
          ts.taxes = ts.taxes.filter((item) => item.id !== target.channexId);
          ts.syncHash = computeChannexSyncHash({
            ...(state.property?.channexPropertyId !== undefined
              ? { property_id: state.property.channexPropertyId }
              : {}),
            title: ts.title,
            currency: ts.currency,
            taxes: ts.taxes,
            ...(ts.associatedRatePlanIds !== undefined
              ? { associated_rate_plan_ids: ts.associatedRatePlanIds }
              : {}),
          });
        }
      }
    }

    state.taxes.delete(target.taxId);
    await this.store.saveHotelState(ctx.hotelId, state);

    return {
      deleted: true,
      taxId: target.taxId,
      channexTaxId: target.channexId,
      updatedTaxSetIds,
    };
  }

  /**
   * Safe delete for a Tax Set:
   * - Blocks deletion of the property's locked default Tax Set (409 `ConflictError`, 0 fetches)
   * - Deletes in Channex FIRST, local state SECOND.
   */
  async deleteTaxSet(
    ctx: TenantContext,
    taxSetId: string,
  ): Promise<DeleteTaxSetResult> {
    assertProvisionAuthority(ctx, { actionLabel: "deleteTaxSet" });

    const state = await this.store.getHotelState(ctx.hotelId);
    const target = this.findStoredTaxSet(state, taxSetId);
    if (target === undefined) {
      throw new AppError(
        404,
        "NOT_FOUND",
        `Tax set "${taxSetId}" not found for hotel "${ctx.hotelId}"`,
      );
    }

    await deleteChannexTaxSet(this.client, target.channexId, {
      defaultTaxSetId: state.property?.defaultTaxSetId ?? null,
    });

    state.taxSets.delete(target.taxSetId);
    await this.store.saveHotelState(ctx.hotelId, state);

    return {
      deleted: true,
      taxSetId: target.taxSetId,
      channexTaxSetId: target.channexId,
    };
  }

  private async resolveSharedGroupId(): Promise<string> {
    const configured = this.client.config.defaultGroupId.trim();
    if (configured.length > 0) {
      return configured;
    }

    const stored = await this.store.getSharedGroupId();
    if (stored !== null && stored.trim().length > 0) {
      return stored;
    }

    const response = assertChannexResponseOk(
      await this.client.post("/api/v1/groups", {
        group: { title: "Proffkit Shared Group" },
      }),
      "Create shared Channex group",
    );
    const createdGroupId = extractChannexResourceId(response.data, "group");
    await this.store.setSharedGroupId(createdGroupId);
    return createdGroupId;
  }

  private async saveTaxInternal(
    ctx: TenantContext,
    state: HotelProvisionState,
    effectiveClient: ChannexHttpClient,
    channexPropertyId: string | null,
    input: ProvisionTaxInput,
    auditMeta?: AuditActorMetadata,
  ): Promise<SaveTaxRuleResult> {
    if (typeof input.taxId !== "string" || input.taxId.trim().length === 0) {
      throw new ValidationError("taxId is required", {
        taxId: ["taxId must be a non-empty string"],
      });
    }

    const trimmedRate =
      typeof input.rate === "string" ? input.rate.trim() : String(input.rate);
    if (!NON_NEGATIVE_DECIMAL_PATTERN.test(trimmedRate)) {
      throw new ValidationError("Invalid tax rate format", {
        rate: ["rate must be a non-negative decimal string"],
      });
    }

    const existing = state.taxes.get(input.taxId);
    const oldSnapshot =
      existing !== undefined ? toTaxAuditSnapshot(existing) : null;

    // 3-Layer Zero-Tax Legal Shield
    if (isZeroTaxRate(trimmedRate)) {
      if (input.taxZeroDisclaimerAccepted !== true) {
        throw new ValidationError(
          "Zero-tax rule requires explicit legal disclaimer acceptance",
          {
            taxZeroDisclaimerAccepted: [
              "Saving a 0% tax rule requires taxZeroDisclaimerAccepted: true",
            ],
          },
          "ZERO_TAX_DISCLAIMER_REQUIRED",
        );
      }

      if (input.logic === "percent" && input.currency !== null) {
        throw new ValidationError("Invalid zero-tax payload", {
          currency: ['currency must be null when tax logic is "percent"'],
        });
      }
      if (input.logic !== "percent" && input.currency === null) {
        throw new ValidationError("Invalid zero-tax payload", {
          currency: [
            `Fixed tax logic "${input.logic}" requires a non-null ISO 4217 currency code`,
          ],
        });
      }
      if (typeof input.title !== "string" || input.title.trim().length === 0) {
        throw new ValidationError("Invalid zero-tax payload", {
          title: ["Tax title must be a non-empty string"],
        });
      }

      const zeroHashPayload = {
        taxId: input.taxId,
        title: input.title.trim(),
        logic: input.logic,
        type: input.type,
        rate: trimmedRate,
        currency: input.currency,
        is_inclusive: input.is_inclusive,
        level: input.level,
        isZeroTax: true,
        taxZeroDisclaimerAccepted: true,
      };
      const syncHash = computeChannexSyncHash(zeroHashPayload);

      if (existing !== undefined && existing.syncHash === syncHash) {
        return { tax: existing, action: "skipped", auditRecord: null };
      }

      const storedZeroTax: StoredTaxState = {
        taxId: input.taxId,
        channexId: existing?.channexId ?? null,
        syncHash,
        title: input.title.trim(),
        logic: input.logic,
        type: input.type,
        rate: trimmedRate,
        currency: input.currency,
        isInclusive: input.is_inclusive,
        level: input.level,
        isZeroTax: true,
        taxZeroDisclaimerAccepted: true,
      };
      state.taxes.set(input.taxId, storedZeroTax);

      const auditRecord = await this.appendTaxAudit(
        ctx,
        oldSnapshot,
        toTaxAuditSnapshot(storedZeroTax),
        auditMeta,
      );

      return { tax: storedZeroTax, action: "local_only", auditRecord };
    }

    // Non-zero tax: validate against strict Channex Tax schema (0 fetches on invalid input)
    const channexTaxInput: ChannexTaxInput = {
      ...(channexPropertyId !== null ? { property_id: channexPropertyId } : {}),
      title: input.title,
      logic: input.logic,
      type: input.type,
      rate: trimmedRate,
      currency: input.currency,
      is_inclusive: input.is_inclusive,
      level: input.level,
      ...(input.applicable_date_ranges !== undefined
        ? { applicable_date_ranges: input.applicable_date_ranges }
        : {}),
      ...(input.skip_nights !== undefined
        ? { skip_nights: input.skip_nights }
        : {}),
      ...(input.max_nights !== undefined
        ? { max_nights: input.max_nights }
        : {}),
    };
    const validatedTax = validateChannexTax(channexTaxInput);

    // If hotel property is provisioned in Channex, sync via hash gate; otherwise store locally
    if (channexPropertyId !== null) {
      const taxSync = await syncEntityToChannex({
        existingId: existing?.channexId,
        existingSyncHash: existing?.syncHash,
        payload: validatedTax,
        create: async () => {
          const res = await upsertChannexTax(
            effectiveClient,
            channexTaxInput,
            null,
          );
          return { id: res.id, response: res };
        },
        update: async (existingId) => {
          const res = await upsertChannexTax(
            effectiveClient,
            channexTaxInput,
            existingId,
          );
          return { id: res.id, response: res };
        },
      });

      if (taxSync.skipped && existing !== undefined) {
        return { tax: existing, action: "skipped", auditRecord: null };
      }

      const storedTax: StoredTaxState = {
        taxId: input.taxId,
        channexId: taxSync.id,
        syncHash: taxSync.syncHash,
        title: validatedTax.title,
        logic: validatedTax.logic,
        type: validatedTax.type,
        rate: validatedTax.rate,
        currency: validatedTax.currency,
        isInclusive: validatedTax.is_inclusive,
        level: validatedTax.level,
        isZeroTax: false,
        taxZeroDisclaimerAccepted: input.taxZeroDisclaimerAccepted === true,
      };
      state.taxes.set(input.taxId, storedTax);

      const auditRecord = await this.appendTaxAudit(
        ctx,
        oldSnapshot,
        toTaxAuditSnapshot(storedTax),
        auditMeta,
      );

      return { tax: storedTax, action: taxSync.action, auditRecord };
    }

    // Local-only pre-provision tax rule save (no Channex property provisioned yet)
    const syncHash = computeChannexSyncHash(validatedTax);
    if (existing !== undefined && existing.syncHash === syncHash) {
      return { tax: existing, action: "skipped", auditRecord: null };
    }

    const storedTax: StoredTaxState = {
      taxId: input.taxId,
      channexId: existing?.channexId ?? null,
      syncHash,
      title: validatedTax.title,
      logic: validatedTax.logic,
      type: validatedTax.type,
      rate: validatedTax.rate,
      currency: validatedTax.currency,
      isInclusive: validatedTax.is_inclusive,
      level: validatedTax.level,
      isZeroTax: false,
      taxZeroDisclaimerAccepted: input.taxZeroDisclaimerAccepted === true,
    };
    state.taxes.set(input.taxId, storedTax);

    const auditRecord = await this.appendTaxAudit(
      ctx,
      oldSnapshot,
      toTaxAuditSnapshot(storedTax),
      auditMeta,
    );

    return { tax: storedTax, action: "local_only", auditRecord };
  }

  private async appendTaxAudit(
    ctx: TenantContext,
    oldValue: Record<string, unknown> | null,
    newValue: Record<string, unknown>,
    auditMeta?: AuditActorMetadata,
  ): Promise<TaxAuditRecord> {
    const existingChain = await this.store.listTaxAuditRecords(ctx.hotelId);
    const lastRecord = existingChain[existingChain.length - 1];
    const prevHash =
      lastRecord !== undefined ? lastRecord.row_sha256 : TAX_AUDIT_GENESIS_HASH;

    const unsignedPayload: Omit<TaxAuditRecord, "row_sha256"> = {
      prev_row_sha256: prevHash,
      hotelId: ctx.hotelId,
      userId: ctx.userId,
      userEmail: auditMeta?.userEmail ?? null,
      role: ctx.role,
      ipAddress: auditMeta?.ipAddress ?? null,
      oldValue,
      newValue,
      createdAtUtc: this.now().toISOString(),
    };

    const record: TaxAuditRecord = {
      ...unsignedPayload,
      row_sha256: computeTaxAuditRowHash(unsignedPayload),
    };

    await this.store.appendTaxAuditRecord(ctx.hotelId, record);
    return record;
  }

  private findStoredRoomType(
    state: HotelProvisionState,
    idOrChannexId: string,
  ): StoredRoomTypeState | undefined {
    const direct = state.roomTypes.get(idOrChannexId);
    if (direct !== undefined) {
      return direct;
    }
    for (const candidate of state.roomTypes.values()) {
      if (candidate.channexId === idOrChannexId) {
        return candidate;
      }
    }
    return undefined;
  }

  private findStoredRatePlan(
    state: HotelProvisionState,
    idOrChannexId: string,
  ): StoredRatePlanState | undefined {
    const direct = state.ratePlans.get(idOrChannexId);
    if (direct !== undefined) {
      return direct;
    }
    for (const candidate of state.ratePlans.values()) {
      if (candidate.channexId === idOrChannexId) {
        return candidate;
      }
    }
    return undefined;
  }

  private findStoredTax(
    state: HotelProvisionState,
    idOrChannexId: string,
  ): StoredTaxState | undefined {
    const direct = state.taxes.get(idOrChannexId);
    if (direct !== undefined) {
      return direct;
    }
    for (const candidate of state.taxes.values()) {
      if (candidate.channexId === idOrChannexId) {
        return candidate;
      }
    }
    return undefined;
  }

  private findStoredTaxSet(
    state: HotelProvisionState,
    idOrChannexId: string,
  ): StoredTaxSetState | undefined {
    const direct = state.taxSets.get(idOrChannexId);
    if (direct !== undefined) {
      return direct;
    }
    for (const candidate of state.taxSets.values()) {
      if (candidate.channexId === idOrChannexId) {
        return candidate;
      }
    }
    return undefined;
  }
}
