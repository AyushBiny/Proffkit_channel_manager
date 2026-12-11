import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertAllowedPropertyType,
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  type ChannexRoomKind,
  CURRENCY_DECIMALS,
  calculateGstPaise,
  type DormGender,
  expandDateRange,
  formatInr,
  formatMinorUnitsToDecimalString,
  getHotelOperationalDate,
  getHotelTodayDate,
  getStayNights,
  isLifetimeNoExpiryLicense,
  LICENSE_POLICY_BY_STATUS,
  LICENSE_STATUSES,
  type MinorUnits,
  parseDecimalStringToMinorUnits,
  serializeMoney,
  type TenantContext,
  ValidationError,
} from "../../packages/core/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("Gate 4: dayjs Date, Money & 04/02 Contracts Alignment", () => {
  it("packages/core/src/date.ts uses dayjs utc+timezone exclusively with ZERO .toISOString()", () => {
    const dateSrc = fs.readFileSync(
      path.join(REPO_ROOT, "packages", "core", "src", "date.ts"),
      "utf8",
    );

    expect(dateSrc).toContain('from "dayjs"');
    expect(dateSrc).toMatch(/dayjs\/plugin\/utc/);
    expect(dateSrc).toMatch(/dayjs\/plugin\/timezone/);
    expect(dateSrc).toContain("dayjs.extend(utc)");
    expect(dateSrc).toContain("dayjs.extend(timezone)");
    expect(dateSrc).not.toContain(".toISOString(");
  });

  it("getHotelTodayDate('Asia/Kolkata') at 01:45 AM IST Friday returns Friday (never Thursday UTC)", () => {
    // 2026-03-19T20:15:00Z === 2026-03-20 01:45:00 IST (Friday)
    const fridayEarlyIst = "2026-03-19T20:15:00Z";
    expect(getHotelTodayDate("Asia/Kolkata", fridayEarlyIst)).toBe(
      "2026-03-20",
    );
    expect(getHotelTodayDate("UTC", fridayEarlyIst)).toBe("2026-03-19");
  });

  it("getHotelOperationalDate('Asia/Kolkata') rolls over at 02:00 AM IST (01:30 -> Thu, 02:05 -> Fri)", () => {
    // 2026-03-19T20:00:00Z === 2026-03-20 01:30:00 IST (Friday, pre-02:00 rollover)
    expect(
      getHotelOperationalDate("Asia/Kolkata", "2026-03-19T20:00:00Z"),
    ).toBe("2026-03-19");

    // 2026-03-19T20:35:00Z === 2026-03-20 02:05:00 IST (Friday, post-02:00 rollover)
    expect(
      getHotelOperationalDate("Asia/Kolkata", "2026-03-19T20:35:00Z"),
    ).toBe("2026-03-20");
  });

  it("getStayNights() and expandDateRange() pass edge cases and reject invalid ranges with 422", () => {
    expect(getStayNights("2024-02-28", "2024-03-01")).toBe(2);
    expect(expandDateRange("2024-02-28", "2024-03-01")).toEqual([
      "2024-02-28",
      "2024-02-29",
    ]);

    expect(getStayNights("2025-12-30", "2026-01-02")).toBe(3);
    expect(expandDateRange("2025-12-30", "2026-01-02")).toEqual([
      "2025-12-30",
      "2025-12-31",
      "2026-01-01",
    ]);

    expect(() => getStayNights("2026-03-20", "2026-03-20")).toThrow(
      ValidationError,
    );
    expect(() => getStayNights("2026-03-21", "2026-03-20")).toThrow(
      ValidationError,
    );
    expect(() => getStayNights("2025-02-29", "2025-03-01")).toThrow(
      ValidationError,
    );
    expect(() => expandDateRange("20-03-2026", "21-03-2026")).toThrow(
      ValidationError,
    );
  });

  it("locks global minorUnits (BigInt), CURRENCY_DECIMALS (2/0/3), calculateGstPaise(), and formatInr()", () => {
    expect(CURRENCY_DECIMALS.INR).toBe(2);
    expect(CURRENCY_DECIMALS.USD).toBe(2);
    expect(CURRENCY_DECIMALS.JPY).toBe(0);
    expect(CURRENCY_DECIMALS.KRW).toBe(0);
    expect(CURRENCY_DECIMALS.BHD).toBe(3);
    expect(CURRENCY_DECIMALS.KWD).toBe(3);
    expect(CURRENCY_DECIMALS.OMR).toBe(3);

    const amountInr: MinorUnits = parseDecimalStringToMinorUnits(
      "1234.56",
      "INR",
    );
    expect(amountInr).toBe(123456n);
    expect(formatMinorUnitsToDecimalString(amountInr, "INR")).toBe("1234.56");

    const amountJpy: MinorUnits = parseDecimalStringToMinorUnits("5000", "JPY");
    expect(amountJpy).toBe(5000n);
    expect(formatMinorUnitsToDecimalString(amountJpy, "JPY")).toBe("5000");

    const amountKwd: MinorUnits = parseDecimalStringToMinorUnits(
      "12.345",
      "KWD",
    );
    expect(amountKwd).toBe(12345n);
    expect(formatMinorUnitsToDecimalString(amountKwd, "KWD")).toBe("12.345");

    const serialized = serializeMoney(123456n, "INR");
    expect(JSON.stringify(serialized)).toBe(
      '{"amount":"1234.56","minorUnits":"123456","currency":"INR"}',
    );

    // India GST slabs: <= ₹7,500 -> 12%, > ₹7,500 -> 18%
    expect(calculateGstPaise(500_000n)).toBe(60_000n);
    expect(calculateGstPaise(750_000n)).toBe(90_000n);
    expect(calculateGstPaise(800_000n)).toBe(144_000n);
    expect(calculateGstPaise(100_000n, 5)).toBe(5_000n);

    expect(formatInr(12_345_678n)).toBe("₹1,23,456.78");
    expect(formatInr(0n)).toBe("₹0.00");
    expect(formatInr(-250_050n)).toBe("-₹2,500.50");
  });

  it("locks 11-type CHANNEX_ALLOWED_PROPERTY_TYPES (blocks villa/apartment/homestay with 422), DormGender, ChannexRoomKind, 4-field TenantContext, and lifetime DESK_ONLY_OWNED", () => {
    expect(CHANNEX_ALLOWED_PROPERTY_TYPES).toHaveLength(11);
    for (const allowed of CHANNEX_ALLOWED_PROPERTY_TYPES) {
      expect(assertAllowedPropertyType(allowed)).toBe(allowed);
    }

    for (const blocked of ["villa", "apartment", "homestay", "chalet"]) {
      let caught: unknown;
      try {
        assertAllowedPropertyType(blocked);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      if (caught instanceof ValidationError) {
        expect(caught.statusCode).toBe(422);
      }
    }

    const gender: DormGender = "MIXED";
    const nullableGender: DormGender = null;
    const roomKind: ChannexRoomKind = "dorm";
    expect(gender).toBe("MIXED");
    expect(nullableGender).toBeNull();
    expect(roomKind).toBe("dorm");

    const tenant: TenantContext = {
      hotelId: "hotel-1",
      userId: "user-1",
      role: "OWNER",
      sessionVersion: 1,
    };
    expect(Object.keys(tenant).sort()).toEqual([
      "hotelId",
      "role",
      "sessionVersion",
      "userId",
    ]);

    expect(LICENSE_STATUSES).toContain("DESK_ONLY_OWNED");
    expect(isLifetimeNoExpiryLicense("DESK_ONLY_OWNED")).toBe(true);
    expect(LICENSE_POLICY_BY_STATUS.DESK_ONLY_OWNED.hasExpiry).toBe(false);
    expect(LICENSE_POLICY_BY_STATUS.DESK_ONLY_OWNED.offlinePmsAllowed).toBe(
      true,
    );
  });
});
