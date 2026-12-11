import {
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  type ChannexAllowedPropertyType,
  type ChannexRoomKind,
  CURRENCY_DECIMALS,
  type DormGender,
  ValidationError,
} from "@proffkit/core";
import { z } from "zod";
import { ChannexSafeTitleSchema } from "../sanitize.js";
import { parseChannexInput } from "./errors.js";

export {
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  type ChannexAllowedPropertyType,
  type ChannexRoomKind,
  type DormGender,
};

export const CHANNEX_BLOCKED_PROPERTY_TYPES = [
  "apartment",
  "villa",
  "homestay",
  "farm_stay",
  "chalet",
  "holiday_home",
  "boat",
  "country_house",
  "camping",
  "tent",
  "holiday_park",
] as const;

export const CHANNEX_ROOM_KINDS = ["room", "dorm"] as const;
export const CHANNEX_DORM_GENDERS = ["MALE", "FEMALE", "MIXED"] as const;

export const CHANNEX_SELL_MODES = ["per_room", "per_person"] as const;
export type ChannexSellMode = (typeof CHANNEX_SELL_MODES)[number];

export const CHANNEX_RATE_MODES = [
  "manual",
  "derived",
  "cascade",
  "auto",
] as const;
export type ChannexRateMode = (typeof CHANNEX_RATE_MODES)[number];

export const CHANNEX_TAX_LOGICS = [
  "percent",
  "per_room",
  "per_room_per_night",
  "per_person",
  "per_person_per_night",
  "per_booking",
] as const;
export type ChannexTaxLogic = (typeof CHANNEX_TAX_LOGICS)[number];

export const CHANNEX_TAX_TYPES = ["tax", "fee", "city_tax"] as const;
export type ChannexTaxType = (typeof CHANNEX_TAX_TYPES)[number];

export const CHANNEX_INTERNET_ACCESS_TYPES = ["none", "wifi", "wired"] as const;
export type ChannexInternetAccessType =
  (typeof CHANNEX_INTERNET_ACCESS_TYPES)[number];

export const CHANNEX_INTERNET_ACCESS_COVERAGES = [
  "entire_property",
  "public_areas",
  "all_rooms",
  "some_rooms",
  "business_centre",
] as const;
export type ChannexInternetAccessCoverage =
  (typeof CHANNEX_INTERNET_ACCESS_COVERAGES)[number];

export const CHANNEX_PARKING_TYPES = ["on_site", "nearby", "none"] as const;
export type ChannexParkingType = (typeof CHANNEX_PARKING_TYPES)[number];

export const CHANNEX_PARKING_RESERVATIONS = [
  "not_available",
  "not_needed",
  "needed",
] as const;
export type ChannexParkingReservation =
  (typeof CHANNEX_PARKING_RESERVATIONS)[number];

export const CHANNEX_PETS_POLICIES = [
  "allowed",
  "not_allowed",
  "by_arrangements",
  "assistive_only",
] as const;
export type ChannexPetsPolicy = (typeof CHANNEX_PETS_POLICIES)[number];

export const CHANNEX_SMOKING_POLICIES = [
  "no_smoking",
  "permitted_areas_only",
  "allowed",
] as const;
export type ChannexSmokingPolicy = (typeof CHANNEX_SMOKING_POLICIES)[number];

export const CHANNEX_MAX_TAXES_PER_PROPERTY = 20 as const;
export const CHANNEX_MAX_TAX_SETS_PER_PROPERTY = 10 as const;
export const CHANNEX_MAX_RATE_PLANS_PER_PROPERTY = 200 as const;
export const CHANNEX_MAX_APPLICABLE_DATE_RANGES = 20 as const;

const HH_MM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/;
const ISO_CURRENCY_PATTERN = /^[A-Z]{3}$/;
const NON_NEGATIVE_DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;
const SIGNED_DECIMAL_PATTERN = /^-?\d+(?:\.\d+)?$/;

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = (() => {
  const set = new Set<string>(Object.keys(CURRENCY_DECIMALS));
  if (typeof Intl.supportedValuesOf === "function") {
    try {
      for (const code of Intl.supportedValuesOf("currency")) {
        set.add(code.toUpperCase());
      }
    } catch {
      // Fallback to @proffkit/core currency table + regex guard if ICU lacks currency list
    }
  }
  return set;
})();

function isValidIso4217Currency(code: string): boolean {
  if (!ISO_CURRENCY_PATTERN.test(code)) {
    return false;
  }
  return SUPPORTED_ISO_CURRENCIES.has(code);
}

function isValidIanaTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed !== "UTC" && !trimmed.includes("/")) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function isValidCalendarIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Exact BigInt-backed comparison of two unsigned decimal strings (ZERO floats).
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
function compareUnsignedDecimalStrings(a: string, b: string): -1 | 0 | 1 {
  const [aWhole = "0", aFrac = ""] = a.split(".");
  const [bWhole = "0", bFrac = ""] = b.split(".");
  const scale = Math.max(aFrac.length, bFrac.length);
  const aScaled = BigInt(`${aWhole}${aFrac.padEnd(scale, "0")}`);
  const bScaled = BigInt(`${bWhole}${bFrac.padEnd(scale, "0")}`);
  if (aScaled < bScaled) {
    return -1;
  }
  if (aScaled > bScaled) {
    return 1;
  }
  return 0;
}

export const ChannexRequiredTitleSchema = ChannexSafeTitleSchema.pipe(
  z
    .string()
    .min(1, "Title must not be empty after sanitization")
    .max(255, "Title must be at most 255 characters"),
);

export const NonEmptyIdSchema = z
  .string()
  .trim()
  .min(1, "Identifier must be a non-empty string");

export const Iso4217CurrencySchema = z
  .string()
  .trim()
  .refine(isValidIso4217Currency, {
    message: "Currency must be a valid 3-letter uppercase ISO 4217 code",
  });

export const IsoCountryCodeSchema = z
  .string()
  .trim()
  .regex(
    ISO_COUNTRY_PATTERN,
    "Country must be a 2-letter uppercase ISO 3166-1 alpha-2 code",
  );

export const IanaTimezoneSchema = z
  .string()
  .trim()
  .refine(isValidIanaTimezone, {
    message:
      "Timezone must be a valid IANA timezone identifier (e.g. Asia/Kolkata)",
  });

export const HhMmTimeSchema = z
  .string()
  .regex(
    HH_MM_PATTERN,
    "Time must match strict 24-hour HH:MM format (00:00 to 23:59)",
  );

export const IsoDateSchema = z.string().refine(isValidCalendarIsoDate, {
  message: "Date must be a valid YYYY-MM-DD calendar date",
});

export const NonNegativeDecimalStringSchema = z
  .string()
  .trim()
  .regex(
    NON_NEGATIVE_DECIMAL_PATTERN,
    "Must be a non-negative decimal string (e.g. '12.50')",
  );

function createCoordinateSchema(
  label: "Latitude" | "Longitude",
  maxLength: number,
  minValue: number,
  maxValue: number,
) {
  return z
    .union([z.string(), z.number()])
    .transform((value) =>
      typeof value === "number" ? String(value) : value.trim(),
    )
    .refine((value) => value.length > 0 && value.length <= maxLength, {
      message: `${label} string must be between 1 and ${maxLength} characters`,
    })
    .refine((value) => SIGNED_DECIMAL_PATTERN.test(value), {
      message: `${label} must be a valid signed decimal coordinate`,
    })
    .refine(
      (value) => {
        const numeric = Number(value);
        return (
          Number.isFinite(numeric) && numeric >= minValue && numeric <= maxValue
        );
      },
      {
        message: `${label} must be within [${minValue}, ${maxValue}]`,
      },
    );
}

export const LatitudeSchema = createCoordinateSchema("Latitude", 11, -90, 90);
export const LongitudeSchema = createCoordinateSchema(
  "Longitude",
  12,
  -180,
  180,
);

// ---------------------------------------------------------------------------
// 1. Property Schema & Locked Settings
// ---------------------------------------------------------------------------

export const CHANNEX_LOCKED_PROPERTY_SETTINGS = {
  allow_availability_autoupdate_on_confirmation: true,
  allow_availability_autoupdate_on_modification: false,
  allow_availability_autoupdate_on_cancellation: false,
  min_stay_type: "both",
  state_length: 365,
  cut_off_time: null,
  cut_off_days: null,
  max_day_advance: null,
} as const;

export interface ChannexLockedPropertySettings {
  readonly allow_availability_autoupdate_on_confirmation: true;
  readonly allow_availability_autoupdate_on_modification: false;
  readonly allow_availability_autoupdate_on_cancellation: false;
  readonly min_stay_type: "both";
  readonly state_length: 365;
  readonly cut_off_time: null;
  readonly cut_off_days: null;
  readonly max_day_advance: null;
  readonly min_price?: string | null;
  readonly max_price?: string | null;
}

export const ChannexLockedPropertySettingsSchema = z
  .object({
    allow_availability_autoupdate_on_confirmation: z.literal(true),
    allow_availability_autoupdate_on_modification: z.literal(false),
    allow_availability_autoupdate_on_cancellation: z.literal(false),
    min_stay_type: z.literal("both"),
    state_length: z.literal(365),
    cut_off_time: z.null(),
    cut_off_days: z.null(),
    max_day_advance: z.null(),
    min_price: NonNegativeDecimalStringSchema.nullable().optional(),
    max_price: NonNegativeDecimalStringSchema.nullable().optional(),
  })
  .superRefine((settings, ctx) => {
    if (
      settings.min_price !== undefined &&
      settings.min_price !== null &&
      settings.max_price !== undefined &&
      settings.max_price !== null &&
      compareUnsignedDecimalStrings(settings.min_price, settings.max_price) > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["min_price"],
        message: "min_price must be less than or equal to max_price",
      });
    }
  });

/**
 * Produces the canonical locked Channex property `settings` object.
 * Always forces confirmation auto-update to `true`, modification & cancellation
 * auto-updates to `false`, `min_stay_type: "both"`, `state_length: 365`, and
 * `cut_off_time` / `cut_off_days` / `max_day_advance` to `null`.
 */
export function buildLockedChannexPropertySettings(priceBounds?: {
  min_price?: string | null;
  max_price?: string | null;
}): ChannexLockedPropertySettings {
  const base: {
    allow_availability_autoupdate_on_confirmation: true;
    allow_availability_autoupdate_on_modification: false;
    allow_availability_autoupdate_on_cancellation: false;
    min_stay_type: "both";
    state_length: 365;
    cut_off_time: null;
    cut_off_days: null;
    max_day_advance: null;
    min_price?: string | null;
    max_price?: string | null;
  } = {
    ...CHANNEX_LOCKED_PROPERTY_SETTINGS,
  };

  if (priceBounds?.min_price !== undefined) {
    base.min_price = priceBounds.min_price;
  }
  if (priceBounds?.max_price !== undefined) {
    base.max_price = priceBounds.max_price;
  }

  return parseChannexInput(
    ChannexLockedPropertySettingsSchema,
    base,
    "Invalid Channex property settings",
  );
}

export const ChannexPropertyTypeSchema = z.enum(
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  {
    errorMap: (issue) => ({
      message:
        issue.code === z.ZodIssueCode.invalid_enum_value
          ? `Property type "${String(issue.received)}" is not allowed for Proffkit Channex provisioning. Allowed types: ${CHANNEX_ALLOWED_PROPERTY_TYPES.join(", ")}`
          : "Invalid Channex property type",
    }),
  },
);

export const ChannexPropertyInputSchema = z
  .object({
    title: ChannexRequiredTitleSchema,
    property_type: ChannexPropertyTypeSchema,
    currency: Iso4217CurrencySchema,
    email: z.string().trim().email("Valid contact email is required"),
    phone: z
      .string()
      .trim()
      .min(1, "Contact phone is required")
      .max(32, "Phone must be at most 32 characters"),
    address: z.string().trim().min(1, "Street address is required").max(255),
    city: z.string().trim().min(1, "City is required").max(100),
    state: z.string().trim().min(1, "State/region is required").max(100),
    zip_code: z.string().trim().min(1, "Postal/ZIP code is required").max(20),
    country: IsoCountryCodeSchema,
    timezone: IanaTimezoneSchema,
    latitude: LatitudeSchema,
    longitude: LongitudeSchema,
    min_price: NonNegativeDecimalStringSchema.nullable().optional(),
    max_price: NonNegativeDecimalStringSchema.nullable().optional(),
    website: z.string().trim().url().nullable().optional(),
    hotel_policy_id: NonEmptyIdSchema.nullable().optional(),
    settings: ChannexLockedPropertySettingsSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const effectiveMin = data.min_price ?? data.settings?.min_price ?? null;
    const effectiveMax = data.max_price ?? data.settings?.max_price ?? null;
    if (
      effectiveMin !== null &&
      effectiveMax !== null &&
      compareUnsignedDecimalStrings(effectiveMin, effectiveMax) > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["min_price"],
        message: "min_price must be less than or equal to max_price",
      });
    }
  });

export type ChannexPropertyInput = z.input<typeof ChannexPropertyInputSchema>;
export type ChannexValidatedProperty = z.output<
  typeof ChannexPropertyInputSchema
>;

export function validateChannexProperty(
  input: unknown,
): ChannexValidatedProperty {
  return parseChannexInput(
    ChannexPropertyInputSchema,
    input,
    "Invalid Channex property payload",
  );
}

// ---------------------------------------------------------------------------
// 2. Hotel Policy Schema (OpenAPI 3.1.0, max 1/property)
// ---------------------------------------------------------------------------

const OptionalNullableDecimalSchema = z
  .union([NonNegativeDecimalStringSchema, z.number().min(0)])
  .transform((val) => (typeof val === "number" ? String(val) : val))
  .nullable()
  .optional();

export const ChannexHotelPolicyInputSchema = z
  .object({
    property_id: NonEmptyIdSchema.optional(),
    title: ChannexRequiredTitleSchema,
    currency: Iso4217CurrencySchema,
    checkin_from_time: HhMmTimeSchema,
    checkin_to_time: HhMmTimeSchema,
    checkout_from_time: HhMmTimeSchema,
    checkout_to_time: HhMmTimeSchema,
    // Explicitly capture and reject legacy 2-field check-in/out keys
    checkin_time: z.unknown().optional(),
    checkout_time: z.unknown().optional(),
    internet_access_type: z.enum(CHANNEX_INTERNET_ACCESS_TYPES),
    internet_access_coverage: z
      .enum(CHANNEX_INTERNET_ACCESS_COVERAGES)
      .nullable()
      .optional(),
    internet_access_cost: OptionalNullableDecimalSchema,
    parking_type: z.enum(CHANNEX_PARKING_TYPES),
    parking_reservation: z.enum(CHANNEX_PARKING_RESERVATIONS),
    parking_is_private: z.boolean().nullable(),
    pets_policy: z.enum(CHANNEX_PETS_POLICIES),
    pets_non_refundable_fee: OptionalNullableDecimalSchema,
    pets_refundable_deposit: OptionalNullableDecimalSchema,
    smoking_policy: z.enum(CHANNEX_SMOKING_POLICIES),
    max_count_of_guests: z
      .number()
      .int("max_count_of_guests must be an integer")
      .min(1, "max_count_of_guests must be >= 1"),
    infant_max_age: z
      .number()
      .int("infant_max_age must be an integer")
      .min(0, "infant_max_age must be between 0 and 10")
      .max(10, "infant_max_age must be between 0 and 10")
      .nullable(),
    children_max_age: z
      .number()
      .int("children_max_age must be an integer")
      .min(0, "children_max_age must be between 0 and 21")
      .max(21, "children_max_age must be between 0 and 21")
      .nullable(),
    is_adults_only: z.boolean().optional(),
    self_checkin_checkout: z.boolean().optional(),
    is_front_desk_24_hours: z.boolean().optional(),
  })
  .superRefine((policy, ctx) => {
    if (policy.checkin_time !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checkin_time"],
        message:
          "Legacy checkin_time is banned in OpenAPI 3.1.0; use checkin_from_time and checkin_to_time",
      });
    }
    if (policy.checkout_time !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checkout_time"],
        message:
          "Legacy checkout_time is banned in OpenAPI 3.1.0; use checkout_from_time and checkout_to_time",
      });
    }

    if (policy.internet_access_type === "none") {
      if (
        policy.internet_access_coverage !== undefined &&
        policy.internet_access_coverage !== null
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["internet_access_coverage"],
          message:
            'internet_access_coverage must be null when internet_access_type is "none"',
        });
      }
      if (
        policy.internet_access_cost !== undefined &&
        policy.internet_access_cost !== null
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["internet_access_cost"],
          message:
            'internet_access_cost must be null when internet_access_type is "none"',
        });
      }
    }

    if (policy.parking_type === "none") {
      if (policy.parking_reservation !== "not_available") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["parking_reservation"],
          message:
            'parking_reservation must be "not_available" when parking_type is "none"',
        });
      }
      if (policy.parking_is_private !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["parking_is_private"],
          message:
            'parking_is_private must be null when parking_type is "none"',
        });
      }
    }

    if (policy.pets_policy === "not_allowed") {
      if (
        policy.pets_non_refundable_fee !== undefined &&
        policy.pets_non_refundable_fee !== null
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pets_non_refundable_fee"],
          message:
            'pets_non_refundable_fee must be null when pets_policy is "not_allowed"',
        });
      }
      if (
        policy.pets_refundable_deposit !== undefined &&
        policy.pets_refundable_deposit !== null
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pets_refundable_deposit"],
          message:
            'pets_refundable_deposit must be null when pets_policy is "not_allowed"',
        });
      }
    }

    if (
      policy.infant_max_age !== null &&
      policy.children_max_age !== null &&
      policy.infant_max_age > policy.children_max_age
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["infant_max_age"],
        message:
          "infant_max_age must be less than or equal to children_max_age",
      });
    }
  })
  .transform((policy) => {
    const {
      checkin_time: _legacyCheckin,
      checkout_time: _legacyCheckout,
      ...rest
    } = policy;
    return {
      ...rest,
      internet_access_coverage:
        rest.internet_access_type === "none"
          ? null
          : (rest.internet_access_coverage ?? null),
      internet_access_cost:
        rest.internet_access_type === "none"
          ? null
          : (rest.internet_access_cost ?? null),
      pets_non_refundable_fee:
        rest.pets_policy === "not_allowed"
          ? null
          : (rest.pets_non_refundable_fee ?? null),
      pets_refundable_deposit:
        rest.pets_policy === "not_allowed"
          ? null
          : (rest.pets_refundable_deposit ?? null),
    };
  });

export type ChannexHotelPolicyInput = z.input<
  typeof ChannexHotelPolicyInputSchema
>;
export type ChannexValidatedHotelPolicy = z.output<
  typeof ChannexHotelPolicyInputSchema
>;

export function validateChannexHotelPolicy(
  input: unknown,
): ChannexValidatedHotelPolicy {
  return parseChannexInput(
    ChannexHotelPolicyInputSchema,
    input,
    "Invalid Channex hotel policy payload",
  );
}

// ---------------------------------------------------------------------------
// 3. Tax Schema (max 20/property)
// ---------------------------------------------------------------------------

export const ChannexTaxApplicableDateRangeSchema = z
  .object({
    after: IsoDateSchema,
    before: IsoDateSchema,
  })
  .superRefine((range, ctx) => {
    if (range.after > range.before) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["after"],
        message: "applicable_date_ranges.after must be <= before",
      });
    }
  });

export type ChannexTaxApplicableDateRange = z.output<
  typeof ChannexTaxApplicableDateRangeSchema
>;

/**
 * Channex Tax pre-flight schema (max 20 per property).
 * Note on compounding order: Channex evaluates the HIGHEST `level` integer first
 * and computes `level: 0` LAST on top of deeper levels.
 */
export const ChannexTaxInputSchema = z
  .object({
    property_id: NonEmptyIdSchema.optional(),
    title: ChannexRequiredTitleSchema,
    logic: z.enum(CHANNEX_TAX_LOGICS),
    type: z.enum(CHANNEX_TAX_TYPES),
    rate: NonNegativeDecimalStringSchema,
    currency: Iso4217CurrencySchema.nullable(),
    is_inclusive: z.boolean(),
    level: z
      .number()
      .int("Tax level must be an integer")
      .min(0, "Tax level must be >= 0"),
    applicable_date_ranges: z
      .array(ChannexTaxApplicableDateRangeSchema)
      .max(
        CHANNEX_MAX_APPLICABLE_DATE_RANGES,
        `At most ${CHANNEX_MAX_APPLICABLE_DATE_RANGES} applicable_date_ranges are allowed`,
      )
      .optional(),
    skip_nights: z.number().int().min(0).nullable().optional(),
    max_nights: z.number().int().min(1).nullable().optional(),
    // Strictly capture and reject deprecated top-level date fields
    applicable_after: z.unknown().optional(),
    applicable_before: z.unknown().optional(),
  })
  .superRefine((tax, ctx) => {
    if (tax.applicable_after !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["applicable_after"],
        message:
          "Deprecated top-level applicable_after is banned; use applicable_date_ranges",
      });
    }
    if (tax.applicable_before !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["applicable_before"],
        message:
          "Deprecated top-level applicable_before is banned; use applicable_date_ranges",
      });
    }

    if (tax.logic === "percent") {
      if (tax.currency !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["currency"],
          message: 'currency must be null when tax logic is "percent"',
        });
      }
      if (
        compareUnsignedDecimalStrings(tax.rate, "0") <= 0 ||
        compareUnsignedDecimalStrings(tax.rate, "100") > 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rate"],
          message: "Percent tax rate must satisfy 0 < rate <= 100",
        });
      }
    } else {
      if (tax.currency === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["currency"],
          message: `Fixed tax logic "${tax.logic}" requires a non-null ISO 4217 currency code`,
        });
      }
      if (compareUnsignedDecimalStrings(tax.rate, "0") <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rate"],
          message: "Fixed tax rate must be strictly greater than 0",
        });
      }
    }
  })
  .transform((tax) => {
    const {
      applicable_after: _deprecatedAfter,
      applicable_before: _deprecatedBefore,
      ...rest
    } = tax;
    return rest;
  });

export type ChannexTaxInput = z.input<typeof ChannexTaxInputSchema>;
export type ChannexValidatedTax = z.output<typeof ChannexTaxInputSchema>;

export function validateChannexTax(input: unknown): ChannexValidatedTax {
  return parseChannexInput(
    ChannexTaxInputSchema,
    input,
    "Invalid Channex tax payload",
  );
}

// ---------------------------------------------------------------------------
// 4. Tax Set Schema (max 10/property; PUT strictly requires complete taxes[])
// ---------------------------------------------------------------------------

export const ChannexTaxSetTaxItemSchema = z.object({
  id: NonEmptyIdSchema,
  level: z
    .number()
    .int("Tax set item level must be an integer")
    .min(0, "Tax set item level must be >= 0"),
});

export type ChannexTaxSetTaxItem = z.output<typeof ChannexTaxSetTaxItemSchema>;

function validateUniqueTaxIds(
  taxes: ReadonlyArray<ChannexTaxSetTaxItem>,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < taxes.length; i += 1) {
    const item = taxes[i];
    if (item === undefined) {
      continue;
    }
    if (seen.has(item.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["taxes", i, "id"],
        message: `Duplicate tax id "${item.id}" in tax set`,
      });
    } else {
      seen.add(item.id);
    }
  }
}

export const ChannexTaxSetInputSchema = z
  .object({
    property_id: NonEmptyIdSchema.optional(),
    title: ChannexRequiredTitleSchema,
    currency: Iso4217CurrencySchema,
    taxes: z.array(ChannexTaxSetTaxItemSchema),
    associated_rate_plan_ids: z.array(NonEmptyIdSchema).optional(),
  })
  .superRefine((taxSet, ctx) => {
    validateUniqueTaxIds(taxSet.taxes, ctx);
  });

/**
 * PUT schema for Channex Tax Sets: strictly requires the complete `taxes` array
 * in both TypeScript and runtime Zod validation (Channex replaces the entire
 * membership list on PUT and wipes taxes if omitted).
 */
export const ChannexTaxSetPutSchema = z
  .object({
    property_id: NonEmptyIdSchema.optional(),
    title: ChannexRequiredTitleSchema,
    currency: Iso4217CurrencySchema,
    taxes: z.array(ChannexTaxSetTaxItemSchema, {
      required_error:
        "PUT /api/v1/tax_sets strictly requires the complete taxes[] array",
      invalid_type_error: "taxes must be an array of { id, level } objects",
    }),
    associated_rate_plan_ids: z.array(NonEmptyIdSchema).optional(),
  })
  .superRefine((taxSet, ctx) => {
    validateUniqueTaxIds(taxSet.taxes, ctx);
  });

export type ChannexTaxSetInput = z.input<typeof ChannexTaxSetInputSchema>;
export type ChannexValidatedTaxSet = z.output<typeof ChannexTaxSetInputSchema>;
export type ChannexTaxSetPutInput = z.input<typeof ChannexTaxSetPutSchema>;
export type ChannexValidatedTaxSetPut = z.output<typeof ChannexTaxSetPutSchema>;

export function validateChannexTaxSet(input: unknown): ChannexValidatedTaxSet {
  return parseChannexInput(
    ChannexTaxSetInputSchema,
    input,
    "Invalid Channex tax set payload",
  );
}

export function validateChannexTaxSetPut(
  input: unknown,
): ChannexValidatedTaxSetPut {
  return parseChannexInput(
    ChannexTaxSetPutSchema,
    input,
    "Invalid Channex tax set PUT payload",
  );
}

// ---------------------------------------------------------------------------
// 5. Room Type Schema (Rooms & Hostel Dorms)
// ---------------------------------------------------------------------------

export const ChannexRoomTypeInputSchema = z
  .object({
    property_id: NonEmptyIdSchema.optional(),
    title: ChannexRequiredTitleSchema,
    room_kind: z.enum(CHANNEX_ROOM_KINDS),
    count_of_rooms: z
      .number()
      .int("count_of_rooms must be an integer")
      .min(1, "count_of_rooms must be >= 1"),
    occ_adults: z
      .number()
      .int("occ_adults must be an integer")
      .min(1, "occ_adults must be >= 1"),
    occ_children: z
      .number()
      .int("occ_children must be an integer")
      .min(0, "occ_children must be >= 0"),
    occ_infants: z
      .number()
      .int("occ_infants must be an integer")
      .min(0, "occ_infants must be >= 0"),
    default_occupancy: z
      .number()
      .int("default_occupancy must be an integer")
      .min(1, "default_occupancy must be >= 1")
      .optional(),
    capacity: z
      .number()
      .int("capacity must be an integer")
      .min(1, "capacity must be >= 1")
      .nullable()
      .optional(),
    dorm_gender: z.enum(CHANNEX_DORM_GENDERS).nullable().optional(),
    pmsRoomTypeId: NonEmptyIdSchema.optional(),
    roomTypeId: NonEmptyIdSchema.optional(),
    codes: z
      .object({
        pms: NonEmptyIdSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .superRefine((room, ctx) => {
    if (
      room.default_occupancy !== undefined &&
      room.default_occupancy > room.occ_adults
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["default_occupancy"],
        message: "default_occupancy must be less than or equal to occ_adults",
      });
    }

    if (room.room_kind === "dorm") {
      if (room.capacity === undefined || room.capacity === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["capacity"],
          message:
            "Dorm room types require a non-null integer capacity >= 1 (bed count per dorm)",
        });
      }
      if (room.occ_adults !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["occ_adults"],
          message:
            "Dorm room types must have occ_adults strictly equal to 1 (per-bed booking)",
        });
      }
    }
  });

export type ChannexRoomTypeInput = z.input<typeof ChannexRoomTypeInputSchema>;
export type ChannexValidatedRoomType = z.output<
  typeof ChannexRoomTypeInputSchema
>;

export function validateChannexRoomType(
  input: unknown,
): ChannexValidatedRoomType {
  return parseChannexInput(
    ChannexRoomTypeInputSchema,
    input,
    "Invalid Channex room type payload",
  );
}

// ---------------------------------------------------------------------------
// 6. Rate Plan Schema (max 200/property) & Immutability Guard
// ---------------------------------------------------------------------------

function parsePercentCandidate(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!SIGNED_DECIMAL_PATTERN.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Recursively inspects `derived_option` for any `decrease_by_percent` rule
 * (both Channex's tuple format `[["decrease_by_percent", "100"]]` and
 * key-value format `{ decrease_by_percent: 100 }`), enforcing strictly `< 100`.
 */
function inspectDerivedOptionForDecreaseByPercent(
  node: unknown,
  path: Array<string | number>,
  ctx: z.RefinementCtx,
): void {
  if (Array.isArray(node)) {
    if (node.length >= 2 && node[0] === "decrease_by_percent") {
      const percent = parsePercentCandidate(node[1]);
      if (percent === null || percent < 0 || percent >= 100) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...path, 1],
          message:
            "derived_option decrease_by_percent value must be >= 0 and strictly < 100",
        });
      }
      return;
    }
    for (let i = 0; i < node.length; i += 1) {
      inspectDerivedOptionForDecreaseByPercent(node[i], [...path, i], ctx);
    }
    return;
  }

  if (typeof node === "object" && node !== null) {
    const entries = Object.entries(node as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (key === "decrease_by_percent") {
        const percent = parsePercentCandidate(value);
        if (percent === null || percent < 0 || percent >= 100) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [...path, key],
            message:
              "derived_option decrease_by_percent value must be >= 0 and strictly < 100",
          });
        }
      } else {
        inspectDerivedOptionForDecreaseByPercent(value, [...path, key], ctx);
      }
    }
  }
}

export const ChannexRatePlanOptionSchema = z
  .object({
    occupancy: z
      .number()
      .int("Option occupancy must be an integer")
      .min(1, "Option occupancy must be >= 1"),
    is_primary: z.boolean(),
    rate: z
      .union([NonNegativeDecimalStringSchema, z.number().int().min(0)])
      .optional(),
    derived_option: z.record(z.unknown()).nullable().optional(),
  })
  .superRefine((option, ctx) => {
    if (option.derived_option !== undefined && option.derived_option !== null) {
      inspectDerivedOptionForDecreaseByPercent(
        option.derived_option,
        ["derived_option"],
        ctx,
      );
    }
  });

export type ChannexRatePlanOption = z.output<
  typeof ChannexRatePlanOptionSchema
>;

export function createChannexRatePlanSchema(occAdultsContext?: number) {
  return z
    .object({
      title: ChannexRequiredTitleSchema,
      property_id: NonEmptyIdSchema,
      room_type_id: NonEmptyIdSchema,
      sell_mode: z.enum(CHANNEX_SELL_MODES),
      rate_mode: z.enum(CHANNEX_RATE_MODES),
      currency: Iso4217CurrencySchema,
      parent_rate_plan_id: NonEmptyIdSchema.nullable().optional(),
      tax_set_id: NonEmptyIdSchema.nullable().optional(),
      meal_type: z.string().trim().min(1).nullable().optional(),
      children_fee: NonNegativeDecimalStringSchema.nullable().optional(),
      infant_fee: NonNegativeDecimalStringSchema.nullable().optional(),
      occ_adults: z.number().int().min(1).optional(),
      options: z
        .array(ChannexRatePlanOptionSchema)
        .min(1, "Rate plan must include at least one occupancy option"),
    })
    .superRefine((plan, ctx) => {
      if (
        (plan.rate_mode === "derived" || plan.rate_mode === "cascade") &&
        (plan.parent_rate_plan_id === undefined ||
          plan.parent_rate_plan_id === null)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["parent_rate_plan_id"],
          message: `rate_mode "${plan.rate_mode}" requires a non-null parent_rate_plan_id`,
        });
      }

      const maxOccupancy = occAdultsContext ?? plan.occ_adults;
      const seenOccupancies = new Set<number>();
      let primaryCount = 0;

      for (let i = 0; i < plan.options.length; i += 1) {
        const opt = plan.options[i];
        if (opt === undefined) {
          continue;
        }
        if (opt.is_primary) {
          primaryCount += 1;
        }
        if (seenOccupancies.has(opt.occupancy)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["options", i, "occupancy"],
            message: `Duplicate occupancy value ${opt.occupancy} in rate plan options`,
          });
        } else {
          seenOccupancies.add(opt.occupancy);
        }
        if (maxOccupancy !== undefined && opt.occupancy > maxOccupancy) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["options", i, "occupancy"],
            message: `Option occupancy (${opt.occupancy}) exceeds room type occ_adults (${maxOccupancy})`,
          });
        }
      }

      if (primaryCount !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["options"],
          message: `Rate plan options must contain exactly one option with is_primary: true (found ${primaryCount})`,
        });
      }
    })
    .transform((plan) => {
      const { occ_adults: _contextOnlyOccAdults, ...wirePlan } = plan;
      return wirePlan;
    });
}

export const ChannexRatePlanInputSchema = createChannexRatePlanSchema();

export type ChannexRatePlanInput = z.input<typeof ChannexRatePlanInputSchema>;
export type ChannexValidatedRatePlan = z.output<
  typeof ChannexRatePlanInputSchema
>;

export function validateChannexRatePlan(
  input: unknown,
  options?: { occAdults?: number },
): ChannexValidatedRatePlan {
  if (
    options?.occAdults !== undefined &&
    (!Number.isInteger(options.occAdults) || options.occAdults < 1)
  ) {
    throw new ValidationError("Invalid occAdults validation context", {
      occAdults: ["occAdults must be an integer >= 1"],
    });
  }
  const schema = createChannexRatePlanSchema(options?.occAdults);
  return parseChannexInput(schema, input, "Invalid Channex rate plan payload");
}

export interface ChannexRatePlanImmutableSnapshot {
  property_id: string;
  room_type_id: string;
  sell_mode: ChannexSellMode;
  currency: string;
  options: ReadonlyArray<{ occupancy: number }>;
}

/**
 * Guards against mutating Channex Rate Plan fields that are permanently immutable
 * after creation (`sell_mode`, `currency`, `property_id`, `room_type_id`, and
 * `options[]` occupancy count/slots). Throws `ValidationError` (422) before any PUT.
 */
export function validateRatePlanUpdateImmutability(
  existing: ChannexRatePlanImmutableSnapshot,
  incoming: ChannexRatePlanImmutableSnapshot,
): void {
  const violations: Record<string, string[]> = {};

  if (existing.sell_mode !== incoming.sell_mode) {
    violations.sell_mode = [
      `Immutable field sell_mode cannot change from "${existing.sell_mode}" to "${incoming.sell_mode}"`,
    ];
  }

  if (existing.currency !== incoming.currency) {
    violations.currency = [
      `Immutable field currency cannot change from "${existing.currency}" to "${incoming.currency}"`,
    ];
  }

  if (existing.property_id !== incoming.property_id) {
    violations.property_id = [
      `Immutable field property_id cannot change from "${existing.property_id}" to "${incoming.property_id}"`,
    ];
  }

  if (existing.room_type_id !== incoming.room_type_id) {
    violations.room_type_id = [
      `Immutable field room_type_id cannot change from "${existing.room_type_id}" to "${incoming.room_type_id}"`,
    ];
  }

  const existingSlots = [...existing.options.map((o) => o.occupancy)].sort(
    (a, b) => a - b,
  );
  const incomingSlots = [...incoming.options.map((o) => o.occupancy)].sort(
    (a, b) => a - b,
  );

  const slotsDiffer =
    existingSlots.length !== incomingSlots.length ||
    existingSlots.some((slot, idx) => slot !== incomingSlots[idx]);

  if (slotsDiffer) {
    violations.options = [
      `Immutable options[] occupancy slots cannot change from [${existingSlots.join(", ")}] to [${incomingSlots.join(", ")}]`,
    ];
  }

  if (Object.keys(violations).length > 0) {
    throw new ValidationError(
      "Cannot mutate immutable Channex rate plan fields on PUT",
      violations,
    );
  }
}
