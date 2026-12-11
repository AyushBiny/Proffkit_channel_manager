import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AppError,
  assertAllowedPropertyType,
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  ConflictError,
  CURRENCY_DECIMALS,
  calculateGstPaise,
  expandDateRange,
  ForbiddenError,
  formatInr,
  formatMinorUnitsToDecimalString,
  getHotelOperationalDate,
  getHotelTodayDate,
  getStayNights,
  isLifetimeNoExpiryLicense,
  LICENSE_POLICY_BY_STATUS,
  parseDecimalStringToMinorUnits,
  parseUntrustedJson,
  RateLimitError,
  serializeMoney,
  toErrorEnvelope,
  UnauthorizedError,
  ValidationError,
} from "../src/index.js";
import {
  randomTokenHex,
  sha256Hex,
  timingSafeEqualHex,
} from "../src/server.js";

describe("@proffkit/core errors & parseUntrustedJson", () => {
  it("constructs AppError subclasses with expected HTTP statuses and envelopes", () => {
    const valErr = new ValidationError("Bad input", { name: ["Required"] });
    expect(valErr).toBeInstanceOf(AppError);
    expect(valErr.statusCode).toBe(422);
    expect(toErrorEnvelope(valErr)).toEqual({
      errors: {
        code: "VALIDATION_ERROR",
        title: "Bad input",
        details: { name: ["Required"] },
      },
    });

    expect(new UnauthorizedError().statusCode).toBe(401);
    expect(new ForbiddenError().statusCode).toBe(403);
    expect(new ConflictError().statusCode).toBe(409);
    expect(new RateLimitError().statusCode).toBe(429);
  });

  it("parses valid JSON strings and throws 422 ValidationError on malformed/invalid inputs", () => {
    const schema = z.object({
      hotelId: z.string().min(1),
      nights: z.number().int().positive(),
    });

    expect(parseUntrustedJson('{"hotelId":"h1","nights":2}', schema)).toEqual({
      hotelId: "h1",
      nights: 2,
    });

    expect(() => parseUntrustedJson("{bad json", schema)).toThrow(
      ValidationError,
    );

    try {
      parseUntrustedJson({ hotelId: "", nights: -1 }, schema);
      expect.unreachable("Expected ValidationError");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      const valErr = err as ValidationError;
      expect(valErr.statusCode).toBe(422);
      expect(valErr.details).toMatchObject({
        hotelId: expect.any(Array),
        nights: expect.any(Array),
      });
    }
  });
});

describe("@proffkit/core date helpers", () => {
  it("computes hotel midnight wall-clock date in Asia/Kolkata without UTC drift", () => {
    // 2026-04-30T20:15:00Z === 2026-05-01 01:45:00+05:30 (Friday IST, Thursday UTC)
    const fridayEarlyIst = "2026-04-30T20:15:00Z";
    expect(getHotelTodayDate("Asia/Kolkata", fridayEarlyIst)).toBe(
      "2026-05-01",
    );
  });

  it("applies 02:00 AM operational rollover in hotel IANA timezone", () => {
    // 01:30 AM IST Friday -> Thursday operational date
    expect(
      getHotelOperationalDate("Asia/Kolkata", "2026-04-30T20:00:00Z"),
    ).toBe("2026-04-30");
    // 02:05 AM IST Friday -> Friday operational date
    expect(
      getHotelOperationalDate("Asia/Kolkata", "2026-04-30T20:35:00Z"),
    ).toBe("2026-05-01");
  });

  it("computes stay nights and expands stay date ranges across leap/year boundaries", () => {
    expect(getStayNights("2024-02-28", "2024-03-01")).toBe(2);
    expect(expandDateRange("2024-02-28", "2024-03-01")).toEqual([
      "2024-02-28",
      "2024-02-29",
    ]);
    expect(expandDateRange("2025-12-31", "2026-01-02")).toEqual([
      "2025-12-31",
      "2026-01-01",
    ]);
    expect(() => getStayNights("2026-05-01", "2026-05-01")).toThrow(
      ValidationError,
    );
    expect(() => getStayNights("2026-02-30", "2026-03-02")).toThrow(
      ValidationError,
    );
  });
});

describe("@proffkit/core 04/02 contracts & money", () => {
  it("enforces 11 allowed Channex property types and rejects vacation rentals with 422", () => {
    expect(CHANNEX_ALLOWED_PROPERTY_TYPES).toHaveLength(11);
    expect(assertAllowedPropertyType("hotel")).toBe("hotel");
    expect(assertAllowedPropertyType("capsule_hotel")).toBe("capsule_hotel");
    expect(() => assertAllowedPropertyType("villa")).toThrow(ValidationError);
    expect(() => assertAllowedPropertyType("apartment")).toThrow(
      ValidationError,
    );
    expect(() => assertAllowedPropertyType("homestay")).toThrow(
      ValidationError,
    );
  });

  it("models DESK_ONLY_OWNED as lifetime no-expiry offline PMS", () => {
    expect(isLifetimeNoExpiryLicense("DESK_ONLY_OWNED")).toBe(true);
    expect(LICENSE_POLICY_BY_STATUS.DESK_ONLY_OWNED).toEqual({
      status: "DESK_ONLY_OWNED",
      hasExpiry: false,
      offlinePmsAllowed: true,
      cloudChannelSyncAllowed: false,
    });
  });

  it("handles 0/2/3-decimal currencies strictly in BigInt minor units plus INR GST/formatting", () => {
    expect(CURRENCY_DECIMALS.INR).toBe(2);
    expect(CURRENCY_DECIMALS.JPY).toBe(0);
    expect(CURRENCY_DECIMALS.KWD).toBe(3);

    expect(formatMinorUnitsToDecimalString(12345n, "INR")).toBe("123.45");
    expect(formatMinorUnitsToDecimalString(1500n, "JPY")).toBe("1500");
    expect(formatMinorUnitsToDecimalString(1005n, "KWD")).toBe("1.005");
    expect(parseDecimalStringToMinorUnits("1.005", "KWD")).toBe(1005n);
    expect(() => parseDecimalStringToMinorUnits("10.5", "JPY")).toThrow(
      ValidationError,
    );

    const jsonPayload = JSON.stringify(serializeMoney(12345n, "INR"));
    expect(JSON.parse(jsonPayload)).toEqual({
      amount: "123.45",
      minorUnits: "12345",
      currency: "INR",
    });

    expect(calculateGstPaise(500_000n)).toBe(60_000n); // 12% on INR 5,000
    expect(calculateGstPaise(1_000_000n)).toBe(180_000n); // 18% on INR 10,000
    expect(formatInr(12_345_678n)).toBe("₹1,23,456.78");
    expect(formatInr(-150_000n)).toBe("-₹1,500.00");
  });
});

describe("@proffkit/core/server node:crypto helpers", () => {
  it("computes sha256, random hex tokens, and constant-time equality", () => {
    const hash = sha256Hex("proffkit");
    expect(hash).toHaveLength(64);
    expect(timingSafeEqualHex(hash, hash)).toBe(true);
    expect(timingSafeEqualHex(hash, sha256Hex("other"))).toBe(false);
    expect(randomTokenHex(16)).toHaveLength(32);
  });
});
