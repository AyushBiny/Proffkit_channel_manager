import {
  assertChannexResponseOk,
  type ChannexHttpClient,
} from "@proffkit/channex-client";
import {
  getHotelEntitlements,
  type HotelEntitlements,
  type LicenseStatus,
  type TenantContext,
} from "@proffkit/core";
import {
  assertProvisionAuthority,
  type ProvisionStateStore,
} from "../services/channex-provision.service.js";

export interface ChannexCutoffDeps {
  store: ProvisionStateStore;
  client?: ChannexHttpClient;
  /**
   * Optional explicit channel IDs to deactivate; falls back to `state.activeChannelIds`
   * and (if `client` and `channexPropertyId` are available) `GET /api/v1/channels`.
   */
  channelIds?: ReadonlyArray<string>;
  /**
   * Optional custom channel deactivation handler (overrides default Channex HTTP call).
   */
  deactivateChannel?: (channelId: string) => Promise<void>;
  now?: () => Date;
}

export interface DeactivateChannelsResult {
  readonly hotelId: string;
  readonly channexPropertyId: string | null;
  readonly deactivatedChannelIds: string[];
  readonly alreadyDisconnected: boolean;
  readonly cutoffAtUtc: string;
}

export interface LicenseStatusChangeDeps extends ChannexCutoffDeps {
  /**
   * Optional spy/override for `deactivateHotelChannels` (defaults to `deactivateHotelChannels`).
   */
  deactivateChannels?: (
    ctx: TenantContext,
    deps: ChannexCutoffDeps,
  ) => Promise<DeactivateChannelsResult>;
}

export interface LicenseStatusChangeResult {
  readonly hotelId: string;
  readonly previousStatus: LicenseStatus;
  readonly newStatus: LicenseStatus;
  readonly entitlements: HotelEntitlements;
  readonly cutoffTriggered: boolean;
  readonly deactivatedChannelIds: string[];
  readonly cutoffResult: DeactivateChannelsResult | null;
}

interface ChannexChannelListEnvelope {
  data?: Array<{
    id?: string;
    attributes?: {
      id?: string;
      is_active?: boolean;
    };
  }>;
}

async function discoverActiveChannexChannels(
  client: ChannexHttpClient,
  channexPropertyId: string,
): Promise<string[]> {
  const response = assertChannexResponseOk(
    await client.get<ChannexChannelListEnvelope>(
      `/api/v1/channels?filter[property_id]=${encodeURIComponent(channexPropertyId)}`,
    ),
    "List Channex channels for cutoff",
  );

  const items = Array.isArray(response.data?.data) ? response.data.data : [];
  const activeIds: string[] = [];

  for (const item of items) {
    if (item.attributes?.is_active === false) {
      continue;
    }
    const id = item.id ?? item.attributes?.id;
    if (typeof id === "string" && id.trim().length > 0) {
      activeIds.push(id.trim());
    }
  }

  return activeIds;
}

/**
 * Disconnects/deactivates all active Channex channels for a hotel so that
 * `DESK_ONLY_OWNED` and `SUSPENDED` hotels incur ₹0/$0 idle Channex spend.
 */
export async function deactivateHotelChannels(
  ctx: TenantContext,
  deps: ChannexCutoffDeps,
): Promise<DeactivateChannelsResult> {
  assertProvisionAuthority(ctx, { actionLabel: "deactivateHotelChannels" });

  const now = deps.now ?? (() => new Date());
  const state = await deps.store.getHotelState(ctx.hotelId);
  const channexPropertyId = state.property?.channexPropertyId ?? null;

  let targetChannelIds: string[];
  if (deps.channelIds !== undefined) {
    targetChannelIds = [...deps.channelIds];
  } else if (state.activeChannelIds.length > 0) {
    targetChannelIds = [...state.activeChannelIds];
  } else if (deps.client !== undefined && channexPropertyId !== null) {
    targetChannelIds = await discoverActiveChannexChannels(
      deps.client,
      channexPropertyId,
    );
  } else {
    targetChannelIds = [];
  }

  const uniqueChannelIds = [...new Set(targetChannelIds)];
  const deactivatedChannelIds: string[] = [];

  for (const channelId of uniqueChannelIds) {
    if (deps.deactivateChannel !== undefined) {
      await deps.deactivateChannel(channelId);
    } else if (deps.client !== undefined) {
      assertChannexResponseOk(
        await deps.client.post(
          `/api/v1/channels/${encodeURIComponent(channelId)}/deactivate`,
          {},
        ),
        `Deactivate Channex channel ${channelId}`,
      );
    }
    deactivatedChannelIds.push(channelId);
  }

  const cutoffAtUtc = now().toISOString();
  state.activeChannelIds = [];
  state.lastCutoffAtUtc = cutoffAtUtc;
  await deps.store.saveHotelState(ctx.hotelId, state);

  return {
    hotelId: ctx.hotelId,
    channexPropertyId,
    deactivatedChannelIds,
    alreadyDisconnected: deactivatedChannelIds.length === 0,
    cutoffAtUtc,
  };
}

/**
 * Transitions a hotel's `LicenseStatus`, evaluates `getHotelEntitlements(newStatus)`,
 * and immediately triggers `deactivateHotelChannels()` whenever `otaChannelSync === false`
 * (i.e. `DESK_ONLY_OWNED` or `SUSPENDED`) to guarantee ₹0/$0 idle Channex billing.
 */
export async function handleLicenseStatusChange(
  ctx: TenantContext,
  newStatus: LicenseStatus,
  deps: LicenseStatusChangeDeps,
): Promise<LicenseStatusChangeResult> {
  assertProvisionAuthority(ctx, { actionLabel: "handleLicenseStatusChange" });

  const entitlements = getHotelEntitlements(newStatus);
  const state = await deps.store.getHotelState(ctx.hotelId);
  const previousStatus = state.licenseStatus;

  state.licenseStatus = newStatus;
  if (newStatus !== "SUSPENDED") {
    state.suspendedAtUtc = null;
    state.suspensionReason = null;
  }
  await deps.store.saveHotelState(ctx.hotelId, state);

  if (!entitlements.otaChannelSync) {
    const runDeactivate = deps.deactivateChannels ?? deactivateHotelChannels;
    const cutoffResult = await runDeactivate(ctx, deps);
    return {
      hotelId: ctx.hotelId,
      previousStatus,
      newStatus,
      entitlements,
      cutoffTriggered: true,
      deactivatedChannelIds: cutoffResult.deactivatedChannelIds,
      cutoffResult,
    };
  }

  return {
    hotelId: ctx.hotelId,
    previousStatus,
    newStatus,
    entitlements,
    cutoffTriggered: false,
    deactivatedChannelIds: [],
    cutoffResult: null,
  };
}
