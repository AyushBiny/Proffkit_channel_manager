import type {
  HotelEntitlements,
  LicenseStatus,
  TenantContext,
} from "@proffkit/core";
import { assertProvisionAuthority } from "../services/channex-provision.service.js";
import {
  type DeactivateChannelsResult,
  handleLicenseStatusChange,
  type LicenseStatusChangeDeps,
} from "./channex-cutoff.js";

export interface SuspendHotelDeps extends LicenseStatusChangeDeps {
  reason?: string | null;
}

export interface SuspendHotelResult {
  readonly hotelId: string;
  readonly previousStatus: LicenseStatus;
  readonly licenseStatus: "SUSPENDED";
  readonly suspendedAtUtc: string;
  readonly reason: string | null;
  readonly entitlements: HotelEntitlements;
  readonly cutoffTriggered: true;
  readonly deactivatedChannelIds: string[];
  readonly cutoffResult: DeactivateChannelsResult | null;
}

/**
 * Transitions a hotel to `SUSPENDED`, triggers immediate Channex channel cutoff
 * via `deactivateHotelChannels()`, and persists suspension state/reason.
 */
export async function suspendHotel(
  ctx: TenantContext,
  deps: SuspendHotelDeps,
): Promise<SuspendHotelResult> {
  assertProvisionAuthority(ctx, { actionLabel: "suspendHotel" });

  const now = deps.now ?? (() => new Date());
  const changeResult = await handleLicenseStatusChange(ctx, "SUSPENDED", deps);

  const suspendedAtUtc = now().toISOString();
  const reason = deps.reason ?? null;
  const state = await deps.store.getHotelState(ctx.hotelId);
  state.licenseStatus = "SUSPENDED";
  state.suspendedAtUtc = suspendedAtUtc;
  state.suspensionReason = reason;
  await deps.store.saveHotelState(ctx.hotelId, state);

  return {
    hotelId: ctx.hotelId,
    previousStatus: changeResult.previousStatus,
    licenseStatus: "SUSPENDED",
    suspendedAtUtc,
    reason,
    entitlements: changeResult.entitlements,
    cutoffTriggered: true,
    deactivatedChannelIds: changeResult.deactivatedChannelIds,
    cutoffResult: changeResult.cutoffResult,
  };
}
