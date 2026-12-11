import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone.js";
import utc from "dayjs/plugin/utc.js";
import { ValidationError } from "./errors.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const STAY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const OPERATIONAL_ROLLOVER_HOURS = 2;

function toHotelZonedDayjs(
  tz: string,
  now?: Date | string | number,
): dayjs.Dayjs {
  const trimmedTz = tz.trim();
  if (trimmedTz.length === 0) {
    throw new ValidationError("Invalid hotel timezone", {
      tz: ["Timezone must be a non-empty IANA identifier"],
    });
  }

  const instant = now === undefined ? dayjs() : dayjs(now);
  if (!instant.isValid()) {
    throw new ValidationError("Invalid reference timestamp", {
      now: ["Reference timestamp could not be parsed"],
    });
  }

  try {
    const zoned = instant.tz(trimmedTz);
    if (!zoned.isValid()) {
      throw new ValidationError("Invalid hotel timezone", {
        tz: [`Unsupported IANA timezone: ${trimmedTz}`],
      });
    }
    return zoned;
  } catch (err) {
    if (err instanceof ValidationError) {
      throw err;
    }
    throw new ValidationError("Invalid hotel timezone", {
      tz: [err instanceof Error ? err.message : "Unsupported IANA timezone"],
    });
  }
}

function parseStayDate(value: string, fieldName: string): dayjs.Dayjs {
  if (!STAY_DATE_PATTERN.test(value)) {
    throw new ValidationError("Invalid stay date format", {
      [fieldName]: [`Expected YYYY-MM-DD stay date, received "${value}"`],
    });
  }

  const parsed = dayjs.utc(value, "YYYY-MM-DD");
  if (!parsed.isValid() || parsed.format("YYYY-MM-DD") !== value) {
    throw new ValidationError("Invalid calendar stay date", {
      [fieldName]: [`"${value}" is not a valid calendar date`],
    });
  }

  return parsed;
}

/**
 * Returns the midnight wall-clock YYYY-MM-DD date in the hotel's IANA timezone.
 */
export function getHotelTodayDate(
  tz: string,
  now?: Date | string | number,
): string {
  return toHotelZonedDayjs(tz, now).format("YYYY-MM-DD");
}

/**
 * Returns the hotel's operational business date using a 02:00 AM local rollover
 * (subtracts 2 hours in the hotel's IANA timezone before formatting YYYY-MM-DD)
 * for Night Audit and Channex ARI clamping.
 */
export function getHotelOperationalDate(
  tz: string,
  now?: Date | string | number,
): string {
  return toHotelZonedDayjs(tz, now)
    .subtract(OPERATIONAL_ROLLOVER_HOURS, "hour")
    .format("YYYY-MM-DD");
}

/**
 * Returns the positive integer count of stay nights between checkIn (inclusive)
 * and checkOut (exclusive). Validates YYYY-MM-DD stay dates strictly.
 */
export function getStayNights(checkIn: string, checkOut: string): number {
  const start = parseStayDate(checkIn, "checkIn");
  const end = parseStayDate(checkOut, "checkOut");
  const nights = end.diff(start, "day");

  if (nights <= 0) {
    throw new ValidationError("Check-out date must be after check-in date", {
      checkOut: [
        `checkOut (${checkOut}) must be strictly after checkIn (${checkIn})`,
      ],
    });
  }

  return nights;
}

/**
 * Expands a stay range into an ordered array of YYYY-MM-DD night dates from
 * checkIn (inclusive) to checkOut (exclusive).
 */
export function expandDateRange(checkIn: string, checkOut: string): string[] {
  const start = parseStayDate(checkIn, "checkIn");
  const nights = getStayNights(checkIn, checkOut);
  const dates: string[] = [];

  for (let offset = 0; offset < nights; offset += 1) {
    dates.push(start.add(offset, "day").format("YYYY-MM-DD"));
  }

  return dates;
}
