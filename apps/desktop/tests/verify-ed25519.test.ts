import {
  generateLicenseKeyPair,
  type OfflineLicensePayload,
  signOfflineLicense,
} from "@proffkit/core/server";
import { describe, expect, it } from "vitest";
import { verifyDesktopOfflineLicense } from "../src/license/verify-ed25519.js";

describe("@proffkit/desktop offline Ed25519 license verifier", () => {
  it("verifies active TRIAL_7D and blocks clock rollback & trial expiry", () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const payload: OfflineLicensePayload = {
      hotelId: "hotel-trial-01",
      licenseStatus: "TRIAL_7D",
      maxRooms: 12,
      issuedAtUtc: "2026-04-01T00:00:00Z",
      expiresAtUtc: "2026-04-08T00:00:00Z",
    };
    const signedLicense = signOfflineLicense(payload, privateKeyPem);

    // Normal monotonic forward progression within 7-day trial
    const okResult = verifyDesktopOfflineLicense({
      signedLicense,
      publicKeyPem,
      lastSeenUtc: "2026-04-03T10:00:00Z",
      nowUtc: "2026-04-04T10:00:00Z",
    });
    expect(okResult.valid).toBe(true);
    expect(okResult.licenseStatus).toBe("TRIAL_7D");
    expect(okResult.entitlements).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: true,
      directWebsite: true,
      ownerMobileApp: true,
      offlineGraceDays: 7,
    });

    // Clock rollback detected when nowUtc < lastSeenUtc
    const rollbackResult = verifyDesktopOfflineLicense({
      signedLicense,
      publicKeyPem,
      lastSeenUtc: "2026-04-05T12:00:00Z",
      nowUtc: "2026-04-04T12:00:00Z",
    });
    expect(rollbackResult.valid).toBe(false);
    expect(rollbackResult.reason).toBe("CLOCK_ROLLBACK");
    expect(rollbackResult.entitlements).toBeNull();

    // Trial expired after 7 days
    const expiredResult = verifyDesktopOfflineLicense({
      signedLicense,
      publicKeyPem,
      lastSeenUtc: "2026-04-07T12:00:00Z",
      nowUtc: "2026-04-08T00:00:01Z",
    });
    expect(expiredResult.valid).toBe(false);
    expect(expiredResult.reason).toBe("TRIAL_EXPIRED");
    expect(expiredResult.entitlements).toBeNull();
  });

  it("keeps DESK_ONLY_OWNED permanently unlocked with zero expiry or clock-rollback lockout", () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const lifetimePayload: OfflineLicensePayload = {
      hotelId: "hotel-owned-01",
      licenseStatus: "DESK_ONLY_OWNED",
      maxRooms: 45,
      issuedAtUtc: "2025-01-01T00:00:00Z",
      expiresAtUtc: null,
    };
    const signedLifetime = signOfflineLicense(lifetimePayload, privateKeyPem);

    const resNullExpiry = verifyDesktopOfflineLicense({
      signedLicense: signedLifetime,
      publicKeyPem,
      lastSeenUtc: "2030-01-01T00:00:00Z",
      nowUtc: "2026-04-01T00:00:00Z",
    });
    expect(resNullExpiry.valid).toBe(true);
    expect(resNullExpiry.entitlements).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: false,
      directWebsite: false,
      ownerMobileApp: false,
      offlineGraceDays: null,
    });

    // Even if a legacy DESK_ONLY_OWNED payload contains a past expiresAtUtc, it stays unlocked
    const pastExpirySigned = signOfflineLicense(
      {
        ...lifetimePayload,
        expiresAtUtc: "2025-12-31T23:59:59Z",
      },
      privateKeyPem,
    );
    const resPastExpiry = verifyDesktopOfflineLicense({
      signedLicense: pastExpirySigned,
      publicKeyPem,
      nowUtc: "2035-06-01T00:00:00Z",
    });
    expect(resPastExpiry.valid).toBe(true);
    expect(resPastExpiry.entitlements?.offlineGraceDays).toBeNull();
  });

  it("rejects tampered signatures and SUSPENDED licenses", () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const signed = signOfflineLicense(
      {
        hotelId: "hotel-01",
        licenseStatus: "DESK_ONLY_OWNED",
        maxRooms: 8,
        issuedAtUtc: "2026-04-01T00:00:00Z",
        expiresAtUtc: null,
      },
      privateKeyPem,
    );

    const tampered = {
      ...signed,
      payload: { ...signed.payload, maxRooms: 99 },
    };
    expect(
      verifyDesktopOfflineLicense({
        signedLicense: tampered,
        publicKeyPem,
      }),
    ).toEqual({
      valid: false,
      reason: "INVALID_SIGNATURE",
      entitlements: null,
    });

    const suspendedSigned = signOfflineLicense(
      {
        hotelId: "hotel-01",
        licenseStatus: "SUSPENDED",
        maxRooms: 8,
        issuedAtUtc: "2026-04-01T00:00:00Z",
        expiresAtUtc: null,
      },
      privateKeyPem,
    );
    const suspendedRes = verifyDesktopOfflineLicense({
      signedLicense: suspendedSigned,
      publicKeyPem,
    });
    expect(suspendedRes.valid).toBe(false);
    expect(suspendedRes.reason).toBe("LICENSE_SUSPENDED");
    expect(suspendedRes.entitlements?.desktopOfflinePms).toBe(false);
  });
});
