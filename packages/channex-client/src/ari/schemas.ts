import {
  type CurrencyCode,
  formatChannexDecimal,
  getHotelOperationalDate,
  ValidationError,
} from "@proffkit/core";
import { z } from "zod";
import { parseChannexInput } from "../errors.js";
import { ChannexSafeTitleSchema } from "../sanitize.js";

export const ALL_CHANNEX_WEEKDAYS = [
  "mo",
  "tu",
  "we",
  "th",
  "fr",
  "sa",
  "su",
] as const;

export type ChannexWeekday = (typeof ALL_CHANNEX_WEEKDAYS)[number];

export const CHANNEX_CHANNEL_RULE_TYPES = [
  "close_out",
  "availability_offset",
  "max_availability",
] as const;

export type ChannexChannelRuleType =
  (typeof CHANNEX_CHANNEL_RULE_TYPES)[number];

export const MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL = 50 as const;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UNSIGNED_DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

const AriNonEmptyIdSchema = z
  .string()
  .trim()
  .min(1, "Identifier must be a non-empty string");

export function isValidAriIsoDate(value: string): boolean {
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
export function compareAriUnsignedDecimals(a: string, b: string): -1 | 0 | 1 {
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

export function isStrictlyPositiveDecimalString(value: string): boolean {
  const trimmed = value.trim();
  if (!UNSIGNED_DECIMAL_PATTERN.test(trimmed)) {
    return false;
  }
  return compareAriUnsignedDecimals(trimmed, "0") > 0;
}

export const AriIsoDateSchema = z.string().refine(isValidAriIsoDate, {
  message: "Date must be a valid YYYY-MM-DD calendar date",
});

export const PositiveDecimalStringSchema = z
  .string()
  .trim()
  .refine(isStrictlyPositiveDecimalString, {
    message:
      "Rate must be a positive decimal string strictly greater than 0 (e.g. '2500.00')",
  });

export const ChannexWeekdaySchema = z.enum(ALL_CHANNEX_WEEKDAYS);

const ChannexDaysArraySchema = z
  .array(ChannexWeekdaySchema)
  .min(1, "days must contain at least one weekday")
  .superRefine((days, ctx) => {
    const seen = new Set<ChannexWeekday>();
    for (let i = 0; i < days.length; i += 1) {
      const day = days[i];
      if (day === undefined) {
        continue;
      }
      if (seen.has(day)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i],
          message: `Duplicate weekday "${day}" in days array`,
        });
      } else {
        seen.add(day);
      }
    }
  });

function validateMutuallyExclusiveDateFields(
  value: {
    readonly date?: string;
    readonly date_from?: string;
    readonly date_to?: string;
  },
  ctx: z.RefinementCtx,
): void {
  const hasDate = value.date !== undefined;
  const hasDateFrom = value.date_from !== undefined;
  const hasDateTo = value.date_to !== undefined;

  if (hasDate && (hasDateFrom || hasDateTo)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["date"],
      message: "date is mutually exclusive with date_from and date_to",
    });
    return;
  }

  if (!hasDate) {
    if (!hasDateFrom || !hasDateTo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [!hasDateFrom ? "date_from" : "date_to"],
        message: "Provide either date OR both date_from and date_to",
      });
      return;
    }

    if (value.date_from !== undefined && value.date_to !== undefined) {
      if (value.date_from > value.date_to) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["date_from"],
          message: `date_from (${value.date_from}) must be <= date_to (${value.date_to})`,
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Availability Update Schema
// ---------------------------------------------------------------------------

export const ChannexAvailabilityUpdateSchema = z
  .object({
    property_id: AriNonEmptyIdSchema,
    room_type_id: AriNonEmptyIdSchema,
    date: AriIsoDateSchema.optional(),
    date_from: AriIsoDateSchema.optional(),
    date_to: AriIsoDateSchema.optional(),
    availability: z
      .number()
      .int("availability must be an integer")
      .min(0, "availability must be >= 0"),
  })
  .strict()
  .superRefine((val, ctx) => {
    validateMutuallyExclusiveDateFields(val, ctx);
  });

export type ChannexAvailabilityUpdateInput = z.input<
  typeof ChannexAvailabilityUpdateSchema
>;
export type ChannexAvailabilityUpdate = z.output<
  typeof ChannexAvailabilityUpdateSchema
>;

// ---------------------------------------------------------------------------
// 2. Restriction Update Schema (Zero-Null Law except max_sell: number | null)
// ---------------------------------------------------------------------------

export const ChannexPerPersonRateItemSchema = z
  .object({
    occupancy: z
      .number()
      .int("occupancy must be an integer")
      .min(1, "occupancy must be >= 1"),
    rate: PositiveDecimalStringSchema,
  })
  .strict();

export type ChannexPerPersonRateItem = z.output<
  typeof ChannexPerPersonRateItemSchema
>;

export const WRITABLE_RESTRICTION_KEYS = [
  "rate",
  "rates",
  "stop_sell",
  "closed_to_arrival",
  "closed_to_departure",
  "min_stay_arrival",
  "min_stay_through",
  "max_stay",
  "max_sell",
  "availability_offset",
] as const;

export type WritableRestrictionKey = (typeof WRITABLE_RESTRICTION_KEYS)[number];

export const ChannexRestrictionUpdateSchema = z
  .object({
    property_id: AriNonEmptyIdSchema,
    rate_plan_id: AriNonEmptyIdSchema,
    date: AriIsoDateSchema.optional(),
    date_from: AriIsoDateSchema.optional(),
    date_to: AriIsoDateSchema.optional(),
    days: ChannexDaysArraySchema.optional(),
    rate: PositiveDecimalStringSchema.optional(),
    rates: z
      .array(ChannexPerPersonRateItemSchema)
      .min(1, "rates must contain at least one occupancy rate")
      .superRefine((items, ctx) => {
        const seen = new Set<number>();
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (item === undefined) {
            continue;
          }
          if (seen.has(item.occupancy)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [i, "occupancy"],
              message: `Duplicate occupancy ${item.occupancy} in rates array`,
            });
          } else {
            seen.add(item.occupancy);
          }
        }
      })
      .optional(),
    stop_sell: z.boolean().optional(),
    closed_to_arrival: z.boolean().optional(),
    closed_to_departure: z.boolean().optional(),
    min_stay_arrival: z
      .number()
      .int("min_stay_arrival must be an integer")
      .min(1, "min_stay_arrival must be >= 1")
      .optional(),
    min_stay_through: z
      .number()
      .int("min_stay_through must be an integer")
      .min(1, "min_stay_through must be >= 1")
      .optional(),
    max_stay: z
      .number()
      .int("max_stay must be an integer")
      .min(1, "max_stay must be >= 1")
      .optional(),
    max_sell: z
      .number()
      .int("max_sell must be an integer")
      .min(0, "max_sell must be >= 0")
      .nullable()
      .optional(),
    availability_offset: z
      .number()
      .int("availability_offset must be an integer")
      .optional(),
    min_stay: z.unknown().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.min_stay !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["min_stay"],
        message:
          "min_stay shorthand is forbidden; use min_stay_arrival and/or min_stay_through",
      });
    }

    validateMutuallyExclusiveDateFields(val, ctx);

    const hasAnyRestrictionField =
      val.rate !== undefined ||
      val.rates !== undefined ||
      val.stop_sell !== undefined ||
      val.closed_to_arrival !== undefined ||
      val.closed_to_departure !== undefined ||
      val.min_stay_arrival !== undefined ||
      val.min_stay_through !== undefined ||
      val.max_stay !== undefined ||
      val.max_sell !== undefined ||
      val.availability_offset !== undefined;

    if (!hasAnyRestrictionField) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message:
          "Restriction update must include at least one writable restriction field",
      });
    }
  })
  .transform((val) => {
    const { min_stay: _forbiddenMinStay, ...rest } = val;
    return rest;
  });

export type ChannexRestrictionUpdateInput = z.input<
  typeof ChannexRestrictionUpdateSchema
>;
export type ChannexRestrictionUpdate = z.output<
  typeof ChannexRestrictionUpdateSchema
>;

// ---------------------------------------------------------------------------
// 3. Channel Availability Rule Schema (max 50 / channel)
// ---------------------------------------------------------------------------

const ChannexRuleTitleSchema = ChannexSafeTitleSchema.pipe(
  z
    .string()
    .min(1, "Rule title must not be empty after sanitization")
    .max(255, "Rule title must be at most 255 characters"),
);

export const ChannexChannelRuleSchema = z
  .object({
    property_id: AriNonEmptyIdSchema.optional(),
    title: ChannexRuleTitleSchema,
    type: z.enum(CHANNEX_CHANNEL_RULE_TYPES),
    value: z.number().int("Rule value must be an integer").nullable(),
    start_date: AriIsoDateSchema,
    end_date: AriIsoDateSchema.nullable(),
    days: ChannexDaysArraySchema,
    affected_channels: z
      .array(AriNonEmptyIdSchema)
      .min(1, "affected_channels must contain at least one channel id"),
    affected_room_types: z
      .array(AriNonEmptyIdSchema)
      .min(1, "affected_room_types must contain at least one room type id"),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.type === "close_out") {
      if (rule.value !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["value"],
          message: 'Rule value must be null when type is "close_out"',
        });
      }
    } else if (rule.type === "availability_offset") {
      if (rule.value === null || rule.value < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["value"],
          message:
            'Rule value must be a positive integer (>= 1) when type is "availability_offset"',
        });
      }
    } else if (rule.type === "max_availability") {
      if (rule.value === null || rule.value < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["value"],
          message:
            'Rule value must be a non-negative integer (>= 0) when type is "max_availability"',
        });
      }
    }

    if (rule.end_date !== null && rule.end_date <= rule.start_date) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["end_date"],
        message: `end_date (${rule.end_date}) must be strictly greater than start_date (${rule.start_date})`,
      });
    }
  });

export type ChannexChannelRuleInput = z.input<typeof ChannexChannelRuleSchema>;
export type ChannexChannelRule = z.output<typeof ChannexChannelRuleSchema>;

// ---------------------------------------------------------------------------
// 4. Pre-Flight Builders & Helpers
// ---------------------------------------------------------------------------

/**
 * Enforces Channex's hard rule: strictly 1 `property_id` per outbound ARI request.
 * Throws `ValidationError` (422) if empty, missing `property_id`, or mixing 2+ properties.
 */
export function assertSingleChannexProperty(
  values: ReadonlyArray<{ readonly property_id: string }>,
): string {
  if (!Array.isArray(values) || values.length === 0) {
    throw new ValidationError("ARI values payload cannot be empty", {
      values: ["At least one ARI update value is required"],
    });
  }

  let singlePropertyId: string | undefined;

  for (let i = 0; i < values.length; i += 1) {
    const item = values[i];
    const rawId = item?.property_id;
    const trimmed = typeof rawId === "string" ? rawId.trim() : "";

    if (trimmed.length === 0) {
      throw new ValidationError("ARI value is missing a valid property_id", {
        [`values.${i}.property_id`]: ["property_id must be a non-empty string"],
      });
    }

    if (singlePropertyId === undefined) {
      singlePropertyId = trimmed;
    } else if (singlePropertyId !== trimmed) {
      throw new ValidationError(
        "Channex ARI requests must target strictly one property_id per request",
        {
          property_id: [
            `Mixed property_id values detected: "${singlePropertyId}" and "${trimmed}"`,
          ],
        },
      );
    }
  }

  if (singlePropertyId === undefined) {
    throw new ValidationError("ARI values payload cannot be empty", {
      values: ["At least one ARI update value is required"],
    });
  }

  return singlePropertyId;
}

/**
 * Clamps free inventory units to Channex's non-negative integer domain (`Math.max(0, Math.trunc(freeUnits))`).
 */
export function clampAvailability(freeUnits: number): number {
  if (typeof freeUnits !== "number" || !Number.isFinite(freeUnits)) {
    throw new ValidationError("Availability must be a finite number", {
      availability: ["freeUnits must be a finite number"],
    });
  }
  const clamped = Math.max(0, Math.trunc(freeUnits));
  return clamped === 0 ? 0 : clamped;
}

export type AriDateTarget =
  | {
      readonly date: string;
      readonly date_from?: undefined;
      readonly date_to?: undefined;
    }
  | {
      readonly date?: undefined;
      readonly date_from: string;
      readonly date_to: string;
    };

/**
 * Clamps an ARI single date or `[date_from, date_to]` span against the hotel's
 * 02:00 AM operational business date (`getHotelOperationalDate(timezone, now)`).
 * - Single `date < operationalToday` -> returns `null` (drop past date)
 * - Range `date_to < operationalToday` -> returns `null` (drop entire past range)
 * - Range `date_from < operationalToday <= date_to` -> clamps `date_from = operationalToday`
 */
export function clampDateRangeToOperationalToday(
  target: AriDateTarget,
  timezone: string,
  now?: Date | string | number,
): AriDateTarget | null {
  const operationalToday = getHotelOperationalDate(timezone, now);

  if (target.date !== undefined) {
    if (!isValidAriIsoDate(target.date)) {
      throw new ValidationError("Invalid ARI date", {
        date: [`"${target.date}" is not a valid YYYY-MM-DD calendar date`],
      });
    }
    if (target.date < operationalToday) {
      return null;
    }
    return { date: target.date };
  }

  if (!isValidAriIsoDate(target.date_from)) {
    throw new ValidationError("Invalid ARI date_from", {
      date_from: [
        `"${target.date_from}" is not a valid YYYY-MM-DD calendar date`,
      ],
    });
  }
  if (!isValidAriIsoDate(target.date_to)) {
    throw new ValidationError("Invalid ARI date_to", {
      date_to: [`"${target.date_to}" is not a valid YYYY-MM-DD calendar date`],
    });
  }
  if (target.date_from > target.date_to) {
    throw new ValidationError("Invalid ARI date range", {
      date_from: [
        `date_from (${target.date_from}) must be <= date_to (${target.date_to})`,
      ],
    });
  }

  if (target.date_to < operationalToday) {
    return null;
  }

  let clampedFrom = target.date_from;
  if (clampedFrom < operationalToday) {
    clampedFrom = operationalToday;
  }

  return {
    date_from: clampedFrom,
    date_to: target.date_to,
  };
}

export interface ChannexRatePlanInheritanceFlags {
  readonly inherit_rate?: boolean;
  readonly inherit_stop_sell?: boolean;
  readonly inherit_closed_to_arrival?: boolean;
  readonly inherit_closed_to_departure?: boolean;
  readonly inherit_min_stay_arrival?: boolean;
  readonly inherit_min_stay_through?: boolean;
  readonly inherit_max_stay?: boolean;
  readonly inherit_max_sell?: boolean;
  readonly inherit_availability_offset?: boolean;
}

export interface RestrictionPatchFields {
  readonly rate?: unknown;
  readonly rates?: unknown;
  readonly stop_sell?: unknown;
  readonly closed_to_arrival?: unknown;
  readonly closed_to_departure?: unknown;
  readonly min_stay_arrival?: unknown;
  readonly min_stay_through?: unknown;
  readonly max_stay?: unknown;
  readonly max_sell?: unknown;
  readonly availability_offset?: unknown;
}

/**
 * Strips any restriction field inherited from a parent rate plan on a derived/child rate plan.
 * Returns `null` if ZERO writable restriction fields remain so the plan can be omitted completely.
 */
export function stripInheritedChildRestrictionFields<
  T extends RestrictionPatchFields,
>(input: T, inheritanceFlags: ChannexRatePlanInheritanceFlags): T | null {
  const copy = { ...input } as Record<string, unknown>;

  if (inheritanceFlags.inherit_rate === true) {
    delete copy.rate;
    delete copy.rates;
  }
  if (inheritanceFlags.inherit_stop_sell === true) {
    delete copy.stop_sell;
  }
  if (inheritanceFlags.inherit_closed_to_arrival === true) {
    delete copy.closed_to_arrival;
  }
  if (inheritanceFlags.inherit_closed_to_departure === true) {
    delete copy.closed_to_departure;
  }
  if (inheritanceFlags.inherit_min_stay_arrival === true) {
    delete copy.min_stay_arrival;
  }
  if (inheritanceFlags.inherit_min_stay_through === true) {
    delete copy.min_stay_through;
  }
  if (inheritanceFlags.inherit_max_stay === true) {
    delete copy.max_stay;
  }
  if (inheritanceFlags.inherit_max_sell === true) {
    delete copy.max_sell;
  }
  if (inheritanceFlags.inherit_availability_offset === true) {
    delete copy.availability_offset;
  }

  let hasWritableField = false;
  for (const key of WRITABLE_RESTRICTION_KEYS) {
    if (copy[key] !== undefined) {
      hasWritableField = true;
      break;
    }
  }

  if (!hasWritableField) {
    return null;
  }

  return copy as T;
}

export interface BuildAvailabilityValueInput {
  readonly property_id: string;
  readonly room_type_id: string;
  readonly date?: string;
  readonly date_from?: string;
  readonly date_to?: string;
  readonly availability?: number;
  readonly freeUnits?: number;
}

export interface BuildAvailabilityValueOptions {
  readonly timezone?: string;
  readonly now?: Date | string | number;
}

/**
 * Sparse builder for a Channex Availability update value:
 * - Clamps negative free inventory to `0`
 * - Clamps past dates via `getHotelOperationalDate(timezone, now)` (returns `null` if dropped)
 * - Omits `undefined` keys and validates with `ChannexAvailabilityUpdateSchema`
 */
export function buildAvailabilityValue(
  input: BuildAvailabilityValueInput,
  options?: BuildAvailabilityValueOptions,
): ChannexAvailabilityUpdate | null {
  const rawUnits = input.availability ?? input.freeUnits;
  if (rawUnits === undefined) {
    throw new ValidationError("Availability value is required", {
      availability: ["Provide availability or freeUnits"],
    });
  }

  const clampedAvailability = clampAvailability(rawUnits);

  const dateFields: Record<string, string> = {};
  if (options?.timezone !== undefined) {
    const target: AriDateTarget =
      input.date !== undefined
        ? { date: input.date }
        : {
            date_from: input.date_from ?? "",
            date_to: input.date_to ?? "",
          };
    const clampedTarget = clampDateRangeToOperationalToday(
      target,
      options.timezone,
      options.now,
    );
    if (clampedTarget === null) {
      return null;
    }
    if (clampedTarget.date !== undefined) {
      dateFields.date = clampedTarget.date;
    } else {
      dateFields.date_from = clampedTarget.date_from;
      dateFields.date_to = clampedTarget.date_to;
    }
  } else {
    if (input.date !== undefined) {
      dateFields.date = input.date;
    }
    if (input.date_from !== undefined) {
      dateFields.date_from = input.date_from;
    }
    if (input.date_to !== undefined) {
      dateFields.date_to = input.date_to;
    }
  }

  const candidate = {
    property_id: input.property_id,
    room_type_id: input.room_type_id,
    ...dateFields,
    availability: clampedAvailability,
  };

  return parseChannexInput(
    ChannexAvailabilityUpdateSchema,
    candidate,
    "Invalid Channex availability update value",
  );
}

export interface BuildRestrictionRateInput {
  readonly occupancy: number;
  readonly rate: string | bigint | number;
}

export interface BuildRestrictionValueInput {
  readonly property_id: string;
  readonly rate_plan_id: string;
  readonly date?: string;
  readonly date_from?: string;
  readonly date_to?: string;
  readonly days?: readonly ChannexWeekday[] | null;
  readonly rate?: string | bigint | number | null;
  readonly rates?: readonly BuildRestrictionRateInput[] | null;
  readonly stop_sell?: boolean | null;
  readonly closed_to_arrival?: boolean | null;
  readonly closed_to_departure?: boolean | null;
  readonly min_stay_arrival?: number | null;
  readonly min_stay_through?: number | null;
  readonly max_stay?: number | null;
  readonly max_sell?: number | null;
  readonly availability_offset?: number | null;
}

export interface BuildRestrictionValueOptions {
  readonly currency?: CurrencyCode;
  readonly timezone?: string;
  readonly now?: Date | string | number;
  readonly inheritanceFlags?: ChannexRatePlanInheritanceFlags;
}

function formatRateInput(
  rawRate: string | bigint | number,
  currency: CurrencyCode | undefined,
  fieldPath: string,
): string {
  if (typeof rawRate === "string") {
    return rawRate.trim();
  }
  if (currency === undefined) {
    throw new ValidationError(
      "currency is required when formatting minor-unit rates",
      {
        [fieldPath]: [
          "Provide options.currency to format bigint/integer minor units via formatChannexDecimal",
        ],
      },
    );
  }
  return formatChannexDecimal(rawRate, currency);
}

/**
 * Zero-null sparse serializer & builder for a Channex Restriction update value:
 * - Omits `undefined` keys and strips `null` on EVERY field EXCEPT `max_sell: null`
 * - Formats integer/BigInt minor-unit rates via `@proffkit/core`'s `formatChannexDecimal()`
 * - Clamps past dates via `getHotelOperationalDate(timezone, now)` (returns `null` if dropped)
 * - Strips inherited fields on child rate plans when `options.inheritanceFlags` is passed (returns `null` if 0 writable fields remain)
 * - Validates strictly via `ChannexRestrictionUpdateSchema`
 */
export function buildRestrictionValue(
  input: BuildRestrictionValueInput,
  options?: BuildRestrictionValueOptions,
): ChannexRestrictionUpdate | null {
  const dateFields: Record<string, string> = {};
  if (options?.timezone !== undefined) {
    const target: AriDateTarget =
      input.date !== undefined
        ? { date: input.date }
        : {
            date_from: input.date_from ?? "",
            date_to: input.date_to ?? "",
          };
    const clampedTarget = clampDateRangeToOperationalToday(
      target,
      options.timezone,
      options.now,
    );
    if (clampedTarget === null) {
      return null;
    }
    if (clampedTarget.date !== undefined) {
      dateFields.date = clampedTarget.date;
    } else {
      dateFields.date_from = clampedTarget.date_from;
      dateFields.date_to = clampedTarget.date_to;
    }
  } else {
    if (input.date !== undefined) {
      dateFields.date = input.date;
    }
    if (input.date_from !== undefined) {
      dateFields.date_from = input.date_from;
    }
    if (input.date_to !== undefined) {
      dateFields.date_to = input.date_to;
    }
  }

  const sparse: Record<string, unknown> = {
    property_id: input.property_id,
    rate_plan_id: input.rate_plan_id,
    ...dateFields,
  };

  if (input.days !== undefined && input.days !== null) {
    sparse.days = [...input.days];
  }
  if (input.rate !== undefined && input.rate !== null) {
    sparse.rate = formatRateInput(input.rate, options?.currency, "rate");
  }
  if (input.rates !== undefined && input.rates !== null) {
    sparse.rates = input.rates.map((item, idx) => ({
      occupancy: item.occupancy,
      rate: formatRateInput(item.rate, options?.currency, `rates.${idx}.rate`),
    }));
  }
  if (input.stop_sell !== undefined && input.stop_sell !== null) {
    sparse.stop_sell = input.stop_sell;
  }
  if (
    input.closed_to_arrival !== undefined &&
    input.closed_to_arrival !== null
  ) {
    sparse.closed_to_arrival = input.closed_to_arrival;
  }
  if (
    input.closed_to_departure !== undefined &&
    input.closed_to_departure !== null
  ) {
    sparse.closed_to_departure = input.closed_to_departure;
  }
  if (input.min_stay_arrival !== undefined && input.min_stay_arrival !== null) {
    sparse.min_stay_arrival = input.min_stay_arrival;
  }
  if (input.min_stay_through !== undefined && input.min_stay_through !== null) {
    sparse.min_stay_through = input.min_stay_through;
  }
  if (input.max_stay !== undefined && input.max_stay !== null) {
    sparse.max_stay = input.max_stay;
  }
  // max_sell is the ONLY Channex ARI restriction field permitted to serialize as explicit null
  if (input.max_sell !== undefined) {
    sparse.max_sell = input.max_sell;
  }
  if (
    input.availability_offset !== undefined &&
    input.availability_offset !== null
  ) {
    sparse.availability_offset = input.availability_offset;
  }

  const afterInheritance =
    options?.inheritanceFlags !== undefined
      ? stripInheritedChildRestrictionFields(sparse, options.inheritanceFlags)
      : sparse;

  if (afterInheritance === null) {
    return null;
  }

  let hasWritableField = false;
  for (const key of WRITABLE_RESTRICTION_KEYS) {
    if (afterInheritance[key] !== undefined) {
      hasWritableField = true;
      break;
    }
  }
  if (!hasWritableField) {
    return null;
  }

  return parseChannexInput(
    ChannexRestrictionUpdateSchema,
    afterInheritance,
    "Invalid Channex restriction update value",
  );
}
