import { ValidationError } from "./errors.js";

/**
 * ISO 4217 3-character uppercase currencies with exact minor-unit decimal places (0, 2, or 3).
 * All monetary amounts are stored as exact integer/BigInt minor units (ZERO floats).
 */
export const CURRENCY_DECIMALS = {
  INR: 2,
  USD: 2,
  EUR: 2,
  GBP: 2,
  AED: 2,
  THB: 2,
  SGD: 2,
  AUD: 2,
  CAD: 2,
  MYR: 2,
  JPY: 0,
  KRW: 0,
  VND: 0,
  IDR: 0,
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

function toIntegerBigInt(
  value: bigint | number,
  fieldName: string,
  allowNegative: boolean,
): bigint {
  let asBigInt: bigint;

  if (typeof value === "bigint") {
    asBigInt = value;
  } else {
    if (!Number.isSafeInteger(value)) {
      throw new ValidationError("Monetary amount must be an exact integer", {
        [fieldName]: ["Floats and unsafe numbers are forbidden for money"],
      });
    }
    asBigInt = BigInt(value);
  }

  if (!allowNegative && asBigInt < 0n) {
    throw new ValidationError("Monetary amount cannot be negative", {
      [fieldName]: ["Amount must be >= 0"],
    });
  }

  return asBigInt;
}

function formatBigIntMinorUnits(
  minorUnits: bigint,
  decimals: 0 | 2 | 3,
): string {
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

export function getCurrencyDecimals(currency: CurrencyCode): 0 | 2 | 3 {
  const decimals = CURRENCY_DECIMALS[currency];
  if (decimals === undefined) {
    throw new ValidationError("Unsupported currency code", {
      currency: [`Currency "${String(currency)}" is not supported`],
    });
  }
  return decimals;
}

/**
 * Converts exact non-negative minor units (`bigint` or safe integer `number`)
 * into a Channex/JSON-safe decimal string without floating-point arithmetic.
 * Throws 422 `ValidationError` on floats or negative amounts.
 */
export function formatChannexDecimal(
  minorUnits: bigint | number,
  currencyCode: CurrencyCode,
): string {
  const decimals = getCurrencyDecimals(currencyCode);
  const exactUnits = toIntegerBigInt(minorUnits, "minorUnits", false);
  return formatBigIntMinorUnits(exactUnits, decimals);
}

export const formatMinorUnitsToDecimalString = formatChannexDecimal;

/**
 * Parses a decimal string into exact BigInt minor units without floating-point math.
 */
export function parseDecimalStringToMinorUnits(
  decimalString: string,
  currency: CurrencyCode,
): MinorUnits {
  const decimals = getCurrencyDecimals(currency);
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
  const decimals = getCurrencyDecimals(currency);
  return {
    amount: formatBigIntMinorUnits(minorUnits, decimals),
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
  nightlyTariffPaise: bigint | number,
): 12 | 18 {
  const tariffBigInt = toIntegerBigInt(
    nightlyTariffPaise,
    "nightlyTariffPaise",
    false,
  );

  return tariffBigInt > INDIA_HIGH_SLAB_THRESHOLD_PAISE ? 18 : 12;
}

/**
 * Calculates Indian GST in exact paise (zero floats, half-up integer rounding).
 * Accepts either `bigint` (returns `bigint`) or safe integer `number` (returns `number`).
 * If `ratePercent` is omitted, applies the India hotel room tariff slab (12% <= INR 7,500; 18% > INR 7,500).
 */
export function calculateGstPaise(
  baseAmountPaise: bigint,
  ratePercent?: number,
): bigint;
export function calculateGstPaise(
  baseAmountPaise: number,
  ratePercent?: number,
): number;
export function calculateGstPaise(
  baseAmountPaise: bigint | number,
  ratePercent?: number,
): bigint | number {
  const isNumberInput = typeof baseAmountPaise === "number";
  const baseBigInt = toIntegerBigInt(baseAmountPaise, "baseAmountPaise", false);

  let effectiveRate: number;
  if (ratePercent === undefined) {
    if (baseBigInt === 0n) {
      return isNumberInput ? 0 : 0n;
    }
    effectiveRate = getIndiaHotelGstRatePercent(baseBigInt);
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

  const gstBigInt = (baseBigInt * BigInt(effectiveRate) + 50n) / 100n;
  if (isNumberInput) {
    const gstNumber = Number(gstBigInt);
    if (!Number.isSafeInteger(gstNumber)) {
      throw new ValidationError("Calculated GST exceeds safe integer range", {
        baseAmountPaise: ["Use bigint minor units for very large amounts"],
      });
    }
    return gstNumber;
  }

  return gstBigInt;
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
 * Formats exact paise (`bigint` or safe integer `number`) into Indian Rupee display format
 * (e.g. `₹1,23,456.78`) without floating-point arithmetic or platform ICU dependencies.
 */
export function formatInr(amountPaise: bigint | number): string {
  const exactPaise = toIntegerBigInt(amountPaise, "amountPaise", true);
  const isNegative = exactPaise < 0n;
  const absPaise = isNegative ? -exactPaise : exactPaise;
  const rupees = absPaise / 100n;
  const remPaise = (absPaise % 100n).toString().padStart(2, "0");
  const formattedRupees = groupIndianDigits(rupees.toString());
  return `${isNegative ? "-" : ""}₹${formattedRupees}.${remPaise}`;
}
