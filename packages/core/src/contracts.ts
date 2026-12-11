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

/**
 * ISO 4217 3-character uppercase currencies with exact minor-unit decimal places (0, 2, or 3).
 * All monetary amounts are stored as exact BigInt minor units (ZERO floats).
 */
export const CURRENCY_DECIMALS = {
  INR: 2,
  USD: 2,
  EUR: 2,
  GBP: 2,
  AED: 2,
  SGD: 2,
  AUD: 2,
  CAD: 2,
  THB: 2,
  MYR: 2,
  IDR: 2,
  JPY: 0,
  KRW: 0,
  VND: 0,
  BHD: 3,
  KWD: 3,
  OMR: 3,
  JOD: 3,
} as const satisfies Record<string, 0 | 2 | 3>;

export type CurrencyCode = keyof typeof CURRENCY_DECIMALS;

export type MinorUnits = bigint;

export interface SerializedMoney {
  amount: string;
  minorUnits: string;
  currency: CurrencyCode;
}

const DECIMAL_STRING_PATTERN = /^(-?)(\d+)(?:\.(\d+))?$/;

export function getCurrencyDecimals(currency: CurrencyCode): 0 | 2 | 3 {
  return CURRENCY_DECIMALS[currency];
}

/**
 * Converts exact BigInt minor units into a JSON-safe decimal string without floats.
 */
export function formatMinorUnitsToDecimalString(
  minorUnits: MinorUnits,
  currency: CurrencyCode,
): string {
  const decimals = CURRENCY_DECIMALS[currency];
  const isNegative = minorUnits < 0n;
  const absUnits = isNegative ? -minorUnits : minorUnits;
  const sign = isNegative ? "-" : "";

  if (decimals === 0) {
    return `${sign}${absUnits.toString()}`;
  }

  const divisor = 10n ** BigInt(decimals);
  const wholePart = absUnits / divisor;
  const fractionalPart = (absUnits % divisor)
    .toString()
    .padStart(decimals, "0");

  return `${sign}${wholePart.toString()}.${fractionalPart}`;
}

/**
 * Parses a decimal string into exact BigInt minor units without floating-point math.
 */
export function parseDecimalStringToMinorUnits(
  decimalString: string,
  currency: CurrencyCode,
): MinorUnits {
  const trimmed = decimalString.trim();
  const match = DECIMAL_STRING_PATTERN.exec(trimmed);
  if (match === null) {
    throw new ValidationError("Invalid monetary decimal string", {
      amount: [`"${decimalString}" is not a valid decimal number`],
    });
  }

  const signStr = match[1] ?? "";
  const wholeStr = match[2] ?? "0";
  const fracStr = match[3] ?? "";
  const decimals = CURRENCY_DECIMALS[currency];

  if (fracStr.length > decimals) {
    throw new ValidationError("Excessive decimal precision for currency", {
      amount: [
        `Currency ${currency} allows at most ${decimals} decimal places, received ${fracStr.length}`,
      ],
    });
  }

  const paddedFrac = fracStr.padEnd(decimals, "0");
  const combined = BigInt(`${wholeStr}${paddedFrac}`);
  return signStr === "-" ? -combined : combined;
}

/**
 * Produces a JSON.stringify-safe representation of a BigInt minor-unit monetary value.
 */
export function serializeMoney(
  minorUnits: MinorUnits,
  currency: CurrencyCode,
): SerializedMoney {
  return {
    amount: formatMinorUnitsToDecimalString(minorUnits, currency),
    minorUnits: minorUnits.toString(),
    currency,
  };
}

const INDIA_HIGH_SLAB_THRESHOLD_PAISE = 750_000n; // INR 7,500.00

/**
 * Returns the applicable Indian hotel accommodation GST percentage for a nightly tariff in paise.
 * Rooms up to INR 7,500/night -> 12%, above INR 7,500/night -> 18%.
 */
export function getIndiaHotelGstRatePercent(
  nightlyTariffPaise: MinorUnits,
): 12 | 18 {
  if (nightlyTariffPaise < 0n) {
    throw new ValidationError("Tariff amount cannot be negative", {
      nightlyTariffPaise: ["Amount in paise must be >= 0"],
    });
  }

  return nightlyTariffPaise > INDIA_HIGH_SLAB_THRESHOLD_PAISE ? 18 : 12;
}

/**
 * Calculates Indian GST in exact paise (BigInt, zero floats, half-up integer rounding).
 * If `ratePercent` is omitted, applies the India hotel room tariff slab (12% <= INR 7,500; 18% > INR 7,500).
 */
export function calculateGstPaise(
  baseAmountPaise: MinorUnits,
  ratePercent?: number,
): MinorUnits {
  if (baseAmountPaise < 0n) {
    throw new ValidationError("Taxable amount cannot be negative", {
      baseAmountPaise: ["Amount in paise must be >= 0"],
    });
  }

  let effectiveRate: number;
  if (ratePercent === undefined) {
    if (baseAmountPaise === 0n) {
      return 0n;
    }
    effectiveRate = getIndiaHotelGstRatePercent(baseAmountPaise);
  } else {
    if (
      !Number.isInteger(ratePercent) ||
      ratePercent < 0 ||
      ratePercent > 100
    ) {
      throw new ValidationError("Invalid GST rate percentage", {
        ratePercent: ["GST rate must be an integer between 0 and 100"],
      });
    }
    effectiveRate = ratePercent;
  }

  return (baseAmountPaise * BigInt(effectiveRate) + 50n) / 100n;
}

function groupIndianDigits(digits: string): string {
  if (digits.length <= 3) {
    return digits;
  }
  const lastThree = digits.slice(-3);
  const remaining = digits.slice(0, -3);
  const groupedLeading = remaining.replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${groupedLeading},${lastThree}`;
}

/**
 * Formats exact paise (BigInt) into Indian Rupee display format (e.g. `₹1,23,456.78`)
 * without floating-point arithmetic or platform ICU dependencies.
 */
export function formatInr(paise: MinorUnits): string {
  const isNegative = paise < 0n;
  const absPaise = isNegative ? -paise : paise;
  const rupees = absPaise / 100n;
  const remPaise = (absPaise % 100n).toString().padStart(2, "0");
  const formattedRupees = groupIndianDigits(rupees.toString());
  return `${isNegative ? "-" : ""}₹${formattedRupees}.${remPaise}`;
}
