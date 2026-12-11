import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AppError,
  assertAllowedPropertyType,
  CHANNEX_ALLOWED_PROPERTY_TYPES,
  type ChannexRoomKind,
  ConflictError,
  CURRENCY_DECIMALS,
  calculateGstPaise,
  DORM_GENDERS,
  type DormGender,
  expandDateRange,
  ForbiddenError,
  formatChannexDecimal,
  formatInr,
  formatMinorUnitsToDecimalString,
  getHotelEntitlements,
  getHotelOperationalDate,
  getHotelTodayDate,
  getRoomTierPolicy,
  getStayNights,
  isLifetimeNoExpiryLicense,
  LICENSE_POLICY_BY_STATUS,
  LICENSE_STATUSES,
  parseDecimalStringToMinorUnits,
  parseUntrustedJson,
  RateLimitError,
  STAFF_ROLES,
  serializeMoney,
  type TenantContext,
  toErrorEnvelope,
  UnauthorizedError,
  ValidationError,
} from "../src/index.js";
import {
  canonicalizeJson,
  generateLicenseKeyPair,
  type OfflineLicensePayload,
  randomTokenHex,
  sha256Hex,
  signOfflineLicense,
  timingSafeEqualHex,
  verifyOfflineLicense,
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

describe("@proffkit/core entitlements, tiers, roles & dorm contracts", () => {
  it("resolves getHotelEntitlements() for all 5 canonical license statuses", () => {
    expect(LICENSE_STATUSES).toEqual([
      "TRIAL_7D",
      "ACTIVE_YEAR1",
      "ACTIVE_AMC",
      "DESK_ONLY_OWNED",
      "SUSPENDED",
    ]);

    expect(getHotelEntitlements("TRIAL_7D")).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: true,
      directWebsite: true,
      ownerMobileApp: true,
      offlineGraceDays: 7,
    });

    expect(getHotelEntitlements("ACTIVE_YEAR1")).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: true,
      directWebsite: true,
      ownerMobileApp: true,
      offlineGraceDays: 30,
    });

    expect(getHotelEntitlements("ACTIVE_AMC")).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: true,
      directWebsite: true,
      ownerMobileApp: true,
      offlineGraceDays: 30,
    });

    expect(getHotelEntitlements("DESK_ONLY_OWNED")).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: false,
      directWebsite: false,
      ownerMobileApp: false,
      offlineGraceDays: null,
    });

    expect(getHotelEntitlements("SUSPENDED")).toEqual({
      desktopOfflinePms: false,
      otaChannelSync: false,
      directWebsite: false,
      ownerMobileApp: false,
      offlineGraceDays: 0,
    });
  });

  it("resolves getRoomTierPolicy() tiers accurately and rejects invalid maxRooms with 422", () => {
    const tier1 = getRoomTierPolicy(10);
    expect(tier1.tier).toBe("TIER_1");
    expect(tier1.setupFeePaise).toBe(35_000_000n);
    expect(tier1.annualAmcPaise).toBe(3_500_000n);
    expect(tier1.setupFeeInr).toBe(350_000);
    expect(tier1.annualAmcInr).toBe(35_000);

    const tier2Low = getRoomTierPolicy(11);
    const tier2High = getRoomTierPolicy(60);
    expect(tier2Low.tier).toBe("TIER_2");
    expect(tier2High.tier).toBe("TIER_2");
    expect(tier2High.setupFeePaise).toBe(40_000_000n);
    expect(tier2High.annualAmcPaise).toBe(4_000_000n);
    expect(tier2High.setupFeeInr).toBe(400_000);
    expect(tier2High.annualAmcInr).toBe(40_000);

    const tier3 = getRoomTierPolicy(61);
    expect(tier3.tier).toBe("TIER_3");
    expect(tier3.setupFeePaise).toBe(45_000_000n);
    expect(tier3.annualAmcPaise).toBe(4_500_000n);
    expect(tier3.setupFeeInr).toBe(450_000);
    expect(tier3.annualAmcInr).toBe(45_000);

    for (const bad of [0, -5, 10.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => getRoomTierPolicy(bad)).toThrow(ValidationError);
    }
  });

  it("exports canonical roles, 4-field TenantContext, and dorm/room contracts", () => {
    expect(STAFF_ROLES).toEqual(["OWNER", "MANAGER", "RECEPTIONIST"]);
    expect(DORM_GENDERS).toEqual(["MALE", "FEMALE", "MIXED"]);

    const tenant: TenantContext = {
      hotelId: "hotel-1",
      userId: "user-1",
      role: "MANAGER",
      sessionVersion: 2,
    };
    const dormGender: DormGender = "FEMALE";
    const roomKind: ChannexRoomKind = "dorm";
    expect(Object.keys(tenant).sort()).toEqual([
      "hotelId",
      "role",
      "sessionVersion",
      "userId",
    ]);
    expect(dormGender).toBe("FEMALE");
    expect(roomKind).toBe("dorm");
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

  it("handles 0/2/3-decimal currencies (including IDR=0), rejects floats/negatives in formatChannexDecimal, and supports bigint+number GST/INR", () => {
    expect(CURRENCY_DECIMALS.INR).toBe(2);
    expect(CURRENCY_DECIMALS.USD).toBe(2);
    expect(CURRENCY_DECIMALS.JPY).toBe(0);
    expect(CURRENCY_DECIMALS.KRW).toBe(0);
    expect(CURRENCY_DECIMALS.VND).toBe(0);
    expect(CURRENCY_DECIMALS.IDR).toBe(0);
    expect(CURRENCY_DECIMALS.BHD).toBe(3);
    expect(CURRENCY_DECIMALS.KWD).toBe(3);
    expect(CURRENCY_DECIMALS.OMR).toBe(3);
    expect(CURRENCY_DECIMALS.JOD).toBe(3);

    expect(formatChannexDecimal(350000n, "INR")).toBe("3500.00");
    expect(formatChannexDecimal(350000, "INR")).toBe("3500.00");
    expect(formatChannexDecimal(12000n, "JPY")).toBe("12000");
    expect(formatChannexDecimal(15500n, "BHD")).toBe("15.500");
    expect(formatChannexDecimal(500000n, "IDR")).toBe("500000");

    expect(() => formatChannexDecimal(12.5, "INR")).toThrow(ValidationError);
    expect(() => formatChannexDecimal(-100n, "INR")).toThrow(ValidationError);
    expect(() => formatChannexDecimal(-100, "INR")).toThrow(ValidationError);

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

    // BigInt + number overloads for calculateGstPaise with half-up integer rounding
    expect(calculateGstPaise(119910, 12)).toBe(14389);
    expect(calculateGstPaise(125, 10)).toBe(13);
    expect(calculateGstPaise(500_000n)).toBe(60_000n);
    expect(calculateGstPaise(750_000n)).toBe(90_000n);
    expect(calculateGstPaise(800_000n)).toBe(144_000n);
    expect(calculateGstPaise(100_000n, 5)).toBe(5_000n);
    expect(() => calculateGstPaise(100.5, 12)).toThrow(ValidationError);
    expect(() => calculateGstPaise(-100, 12)).toThrow(ValidationError);
    expect(() => calculateGstPaise(-100n, 12)).toThrow(ValidationError);

    expect(formatInr(12_345_678n)).toBe("₹1,23,456.78");
    expect(formatInr(12_345_678)).toBe("₹1,23,456.78");
    expect(formatInr(-150_000n)).toBe("-₹1,500.00");
    expect(() => formatInr(123.45)).toThrow(ValidationError);
  });
});

describe("@proffkit/core/server node:crypto & Ed25519 helpers", () => {
  it("computes sha256, random hex tokens, and constant-time equality", () => {
    const hash = sha256Hex("proffkit");
    expect(hash).toHaveLength(64);
    expect(timingSafeEqualHex(hash, hash)).toBe(true);
    expect(timingSafeEqualHex(hash, sha256Hex("other"))).toBe(false);
    expect(randomTokenHex(16)).toHaveLength(32);
  });

  it("signs and verifies offline licenses with Ed25519 and rejects 1-char tampers safely", () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const otherKeyPair = generateLicenseKeyPair();

    const payload: OfflineLicensePayload = {
      hotelId: "hotel-goa-01",
      licenseStatus: "DESK_ONLY_OWNED",
      maxRooms: 24,
      issuedAtUtc: "2026-04-01T00:00:00Z",
      expiresAtUtc: null,
    };

    const signed = signOfflineLicense(payload, privateKeyPem);
    expect(signed.algorithm).toBe("ed25519");
    expect(verifyOfflineLicense(signed, publicKeyPem)).toBe(true);

    // Canonical JSON verification ignores object property insertion order
    const reorderedSigned = {
      ...signed,
      payload: {
        expiresAtUtc: null,
        issuedAtUtc: "2026-04-01T00:00:00Z",
        maxRooms: 24,
        licenseStatus: "DESK_ONLY_OWNED",
        hotelId: "hotel-goa-01",
      },
    };
    expect(canonicalizeJson(payload)).toBe(
      canonicalizeJson(reorderedSigned.payload),
    );
    expect(verifyOfflineLicense(reorderedSigned, publicKeyPem)).toBe(true);

    // 1-char tamper in payload -> returns false without throwing
    const tamperedPayload = {
      ...signed,
      payload: { ...payload, hotelId: "hotel-goa-02" },
    };
    expect(verifyOfflineLicense(tamperedPayload, publicKeyPem)).toBe(false);

    // 1-char tamper in signature -> returns false without throwing
    const firstChar = signed.signatureBase64.charAt(0);
    const flippedFirst = firstChar === "A" ? "B" : "A";
    const tamperedSig = {
      ...signed,
      signatureBase64: `${flippedFirst}${signed.signatureBase64.slice(1)}`,
    };
    expect(verifyOfflineLicense(tamperedSig, publicKeyPem)).toBe(false);

    // 1-char tamper at end of signature -> returns false without throwing
    const lastChar = signed.signatureBase64.at(-1);
    const flippedLast = lastChar === "=" ? "A" : "=";
    const tamperedEndSig = {
      ...signed,
      signatureBase64: `${signed.signatureBase64.slice(0, -1)}${flippedLast}`,
    };
    expect(verifyOfflineLicense(tamperedEndSig, publicKeyPem)).toBe(false);

    // Wrong public key or corrupted inputs -> false without throwing
    expect(verifyOfflineLicense(signed, otherKeyPair.publicKeyPem)).toBe(false);
    expect(verifyOfflineLicense(signed, "not-a-valid-pem")).toBe(false);
    expect(verifyOfflineLicense(null, publicKeyPem)).toBe(false);
  });
});
