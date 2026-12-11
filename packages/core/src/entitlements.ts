import { ValidationError } from "./errors.js";

/**
 * Canonical Proffkit license lifecycle statuses (04/02 single source of truth).
 *
 * `DESK_ONLY_OWNED` represents a lifetime, no-expiry offline PMS entitlement
 * (desktop-only operation continues indefinitely with zero cloud subscription).
 */
export const LICENSE_STATUSES = [
  "TRIAL_7D",
  "ACTIVE_YEAR1",
  "ACTIVE_AMC",
  "DESK_ONLY_OWNED",
  "SUSPENDED",
] as const;

export type LicenseStatus = (typeof LICENSE_STATUSES)[number];

export const LIFETIME_OFFLINE_LICENSE_STATUS = "DESK_ONLY_OWNED" as const;

export interface LicensePolicyDescriptor {
  readonly status: LicenseStatus;
  readonly hasExpiry: boolean;
  readonly offlinePmsAllowed: boolean;
  readonly cloudChannelSyncAllowed: boolean;
}

export const LICENSE_POLICY_BY_STATUS: Record<
  LicenseStatus,
  LicensePolicyDescriptor
> = {
  TRIAL_7D: {
    status: "TRIAL_7D",
    hasExpiry: true,
    offlinePmsAllowed: true,
    cloudChannelSyncAllowed: true,
  },
  ACTIVE_YEAR1: {
    status: "ACTIVE_YEAR1",
    hasExpiry: true,
    offlinePmsAllowed: true,
    cloudChannelSyncAllowed: true,
  },
  ACTIVE_AMC: {
    status: "ACTIVE_AMC",
    hasExpiry: true,
    offlinePmsAllowed: true,
    cloudChannelSyncAllowed: true,
  },
  DESK_ONLY_OWNED: {
    status: "DESK_ONLY_OWNED",
    hasExpiry: false,
    offlinePmsAllowed: true,
    cloudChannelSyncAllowed: false,
  },
  SUSPENDED: {
    status: "SUSPENDED",
    hasExpiry: true,
    offlinePmsAllowed: false,
    cloudChannelSyncAllowed: false,
  },
};

export function isLifetimeNoExpiryLicense(status: LicenseStatus): boolean {
  return status === LIFETIME_OFFLINE_LICENSE_STATUS;
}

export interface HotelEntitlements {
  desktopOfflinePms: boolean;
  otaChannelSync: boolean;
  directWebsite: boolean;
  ownerMobileApp: boolean;
  offlineGraceDays: number | null;
}

const ENTITLEMENTS_BY_STATUS: Record<
  LicenseStatus,
  Readonly<HotelEntitlements>
> = {
  TRIAL_7D: {
    desktopOfflinePms: true,
    otaChannelSync: true,
    directWebsite: true,
    ownerMobileApp: true,
    offlineGraceDays: 7,
  },
  ACTIVE_YEAR1: {
    desktopOfflinePms: true,
    otaChannelSync: true,
    directWebsite: true,
    ownerMobileApp: true,
    offlineGraceDays: 30,
  },
  ACTIVE_AMC: {
    desktopOfflinePms: true,
    otaChannelSync: true,
    directWebsite: true,
    ownerMobileApp: true,
    offlineGraceDays: 30,
  },
  DESK_ONLY_OWNED: {
    desktopOfflinePms: true,
    otaChannelSync: false,
    directWebsite: false,
    ownerMobileApp: false,
    offlineGraceDays: null,
  },
  SUSPENDED: {
    desktopOfflinePms: false,
    otaChannelSync: false,
    directWebsite: false,
    ownerMobileApp: false,
    offlineGraceDays: 0,
  },
};

/**
 * Pure entitlement resolver mapping a canonical `LicenseStatus` to active product capabilities.
 * `DESK_ONLY_OWNED` guarantees lifetime desktop offline PMS (`offlineGraceDays: null`).
 */
export function getHotelEntitlements(status: LicenseStatus): HotelEntitlements {
  const entitlement = ENTITLEMENTS_BY_STATUS[status];
  if (entitlement === undefined) {
    throw new ValidationError("Unknown license status", {
      status: [
        `License status "${String(status)}" is invalid. Allowed values: ${LICENSE_STATUSES.join(", ")}`,
      ],
    });
  }
  return { ...entitlement };
}

export type RoomTierId = "TIER_1" | "TIER_2" | "TIER_3";

export interface RoomTierPolicy {
  readonly tier: RoomTierId;
  readonly label: string;
  readonly minRooms: number;
  readonly maxRooms: number | null;
  readonly setupFeePaise: bigint;
  readonly annualAmcPaise: bigint;
  readonly setupFeeInr: number;
  readonly annualAmcInr: number;
}

const ROOM_TIER_1: RoomTierPolicy = {
  tier: "TIER_1",
  label: "1-10 Rooms",
  minRooms: 1,
  maxRooms: 10,
  setupFeePaise: 35_000_000n,
  annualAmcPaise: 3_500_000n,
  setupFeeInr: 350_000,
  annualAmcInr: 35_000,
};

const ROOM_TIER_2: RoomTierPolicy = {
  tier: "TIER_2",
  label: "11-60 Rooms",
  minRooms: 11,
  maxRooms: 60,
  setupFeePaise: 40_000_000n,
  annualAmcPaise: 4_000_000n,
  setupFeeInr: 400_000,
  annualAmcInr: 40_000,
};

const ROOM_TIER_3: RoomTierPolicy = {
  tier: "TIER_3",
  label: "61+ Rooms",
  minRooms: 61,
  maxRooms: null,
  setupFeePaise: 45_000_000n,
  annualAmcPaise: 4_500_000n,
  setupFeeInr: 450_000,
  annualAmcInr: 45_000,
};

/**
 * Resolves Proffkit setup fee and annual AMC pricing policy from hotel room capacity.
 * - Tier 1 (`<= 10` rooms): ₹3,50,000 setup + ₹35,000/yr AMC
 * - Tier 2 (`11–60` rooms): ₹4,00,000 setup + ₹40,000/yr AMC
 * - Tier 3 (`> 60` rooms): ₹4,50,000 setup + ₹45,000/yr AMC
 */
export function getRoomTierPolicy(maxRooms: number): RoomTierPolicy {
  if (!Number.isSafeInteger(maxRooms) || maxRooms <= 0) {
    throw new ValidationError("Invalid room count for pricing tier", {
      maxRooms: ["maxRooms must be a positive safe integer"],
    });
  }

  if (maxRooms <= 10) {
    return { ...ROOM_TIER_1 };
  }
  if (maxRooms <= 60) {
    return { ...ROOM_TIER_2 };
  }
  return { ...ROOM_TIER_3 };
}
