import { ValidationError } from "./errors.js";

export {
  STAFF_ROLES,
  type StaffRole,
  type TenantContext,
} from "./auth/roles.js";
export {
  getHotelEntitlements,
  getRoomTierPolicy,
  type HotelEntitlements,
  isLifetimeNoExpiryLicense,
  LICENSE_POLICY_BY_STATUS,
  LICENSE_STATUSES,
  LIFETIME_OFFLINE_LICENSE_STATUS,
  type LicensePolicyDescriptor,
  type LicenseStatus,
  type RoomTierId,
  type RoomTierPolicy,
} from "./entitlements.js";
export {
  CHANNEX_ROOM_KINDS,
  type ChannexRoomKind,
  DORM_GENDERS,
  type DormGender,
} from "./pms/dorm.js";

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
