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

export const STAFF_ROLES = ["OWNER", "MANAGER", "RECEPTIONIST"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/**
 * Strictly 4-field authenticated tenant context propagated across API/services.
 */
export interface TenantContext {
  hotelId: string;
  userId: string;
  role: StaffRole;
  sessionVersion: number;
}

export type DormGender = "MALE" | "FEMALE" | "MIXED" | null;

export type ChannexRoomKind = "room" | "dorm";

/**
 * Strictly allowed hotel/hostel property types for Channex provisioning.
 * Vacation rentals (villa, apartment, homestay, farm_stay, chalet, etc.) are rejected.
 */
export const CHANNEX_ALLOWED_PROPERTY_TYPES = [
  "hotel",
  "hostel",
  "resort",
  "guest_house",
  "inn",
  "lodge",
  "motel",
  "apart_hotel",
  "capsule_hotel",
  "riad",
  "ryokan",
] as const;

export type ChannexAllowedPropertyType =
  (typeof CHANNEX_ALLOWED_PROPERTY_TYPES)[number];

const CHANNEX_ALLOWED_PROPERTY_TYPE_SET: ReadonlySet<string> = new Set(
  CHANNEX_ALLOWED_PROPERTY_TYPES,
);

export function assertAllowedPropertyType(
  propertyType: string,
): ChannexAllowedPropertyType {
  if (!CHANNEX_ALLOWED_PROPERTY_TYPE_SET.has(propertyType)) {
    throw new ValidationError("Unsupported property type for Channex", {
      propertyType: [
        `Property type "${propertyType}" is not allowed. Allowed types: ${CHANNEX_ALLOWED_PROPERTY_TYPES.join(", ")}`,
      ],
    });
  }

  return propertyType as ChannexAllowedPropertyType;
}
