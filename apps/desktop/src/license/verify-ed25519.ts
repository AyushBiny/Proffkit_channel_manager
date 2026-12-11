import {
  getHotelEntitlements,
  type HotelEntitlements,
  isLifetimeNoExpiryLicense,
  LICENSE_STATUSES,
  type LicenseStatus,
} from "@proffkit/core";
import {
  type OfflineLicensePayload,
  type SignedOfflineLicense,
  verifyOfflineLicense,
} from "@proffkit/core/server";

export type DesktopLicenseFailureReason =
  | "INVALID_SIGNATURE"
  | "INVALID_LICENSE_STATUS"
  | "CLOCK_ROLLBACK"
  | "TRIAL_EXPIRED"
  | "LICENSE_EXPIRED"
  | "LICENSE_SUSPENDED"
  | "INVALID_TIMESTAMP";

export interface DesktopLicenseVerificationInput {
  signedLicense: SignedOfflineLicense<OfflineLicensePayload>;
  publicKeyPem: string;
  /**
   * Persisted monotonic `last_seen_utc` watermark from local desktop storage.
   * Used to detect clock rollback for `TRIAL_7D` and active time-bound licenses.
   */
  lastSeenUtc?: string | Date | number | null;
  /**
   * Current system UTC timestamp (defaults to `new Date()`).
   */
  nowUtc?: string | Date | number;
}

export interface DesktopLicenseVerificationResult {
  valid: boolean;
  reason?: DesktopLicenseFailureReason;
  licenseStatus?: LicenseStatus;
  entitlements: HotelEntitlements | null;
  nextLastSeenUtc?: string;
}

const VALID_LICENSE_STATUS_SET: ReadonlySet<string> = new Set(LICENSE_STATUSES);

function parseUtcMillis(value: string | Date | number): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function isValidLicenseStatus(value: unknown): value is LicenseStatus {
  return typeof value === "string" && VALID_LICENSE_STATUS_SET.has(value);
}

/**
 * Thin Electron main-process offline license verifier.
 *
 * - Cryptographically verifies Ed25519 signature via `@proffkit/core/server`.
 * - Resolves capability flags via `@proffkit/core`'s `getHotelEntitlements()`.
 * - Keeps `DESK_ONLY_OWNED` permanently unlocked with zero expiry or clock-rollback lockout.
 * - Enforces monotonic `last_seen_utc` clock-rollback detection and expiry checks for `TRIAL_7D`.
 */
export function verifyDesktopOfflineLicense(
  input: DesktopLicenseVerificationInput,
): DesktopLicenseVerificationResult {
  const signatureOk = verifyOfflineLicense(
    input.signedLicense,
    input.publicKeyPem,
  );
  if (!signatureOk) {
    return {
      valid: false,
      reason: "INVALID_SIGNATURE",
      entitlements: null,
    };
  }

  const payload = input.signedLicense.payload;
  if (!isValidLicenseStatus(payload.licenseStatus)) {
    return {
      valid: false,
      reason: "INVALID_LICENSE_STATUS",
      entitlements: null,
    };
  }

  const licenseStatus = payload.licenseStatus;
  const entitlements = getHotelEntitlements(licenseStatus);

  const nowMs =
    input.nowUtc === undefined ? Date.now() : parseUtcMillis(input.nowUtc);
  if (nowMs === null) {
    return {
      valid: false,
      reason: "INVALID_TIMESTAMP",
      licenseStatus,
      entitlements: null,
    };
  }

  // DESK_ONLY_OWNED is lifetime no-expiry offline PMS: never reject on expiresAtUtc or clock rollback.
  if (isLifetimeNoExpiryLicense(licenseStatus)) {
    const lastSeenMs =
      input.lastSeenUtc !== undefined && input.lastSeenUtc !== null
        ? parseUtcMillis(input.lastSeenUtc)
        : null;
    const nextWatermarkMs =
      lastSeenMs !== null && lastSeenMs > nowMs ? lastSeenMs : nowMs;

    return {
      valid: true,
      licenseStatus,
      entitlements,
      nextLastSeenUtc: new Date(nextWatermarkMs).toISOString(),
    };
  }

  if (licenseStatus === "SUSPENDED") {
    return {
      valid: false,
      reason: "LICENSE_SUSPENDED",
      licenseStatus,
      entitlements,
    };
  }

  if (input.lastSeenUtc !== undefined && input.lastSeenUtc !== null) {
    const lastSeenMs = parseUtcMillis(input.lastSeenUtc);
    if (lastSeenMs === null) {
      return {
        valid: false,
        reason: "INVALID_TIMESTAMP",
        licenseStatus,
        entitlements: null,
      };
    }

    if (nowMs < lastSeenMs) {
      return {
        valid: false,
        reason: "CLOCK_ROLLBACK",
        licenseStatus,
        entitlements: null,
      };
    }
  }

  if (licenseStatus === "TRIAL_7D") {
    if (payload.expiresAtUtc === null || payload.expiresAtUtc === undefined) {
      return {
        valid: false,
        reason: "TRIAL_EXPIRED",
        licenseStatus,
        entitlements: null,
      };
    }

    const expiresMs = parseUtcMillis(payload.expiresAtUtc);
    if (expiresMs === null) {
      return {
        valid: false,
        reason: "INVALID_TIMESTAMP",
        licenseStatus,
        entitlements: null,
      };
    }

    if (nowMs > expiresMs) {
      return {
        valid: false,
        reason: "TRIAL_EXPIRED",
        licenseStatus,
        entitlements: null,
      };
    }

    return {
      valid: true,
      licenseStatus,
      entitlements,
      nextLastSeenUtc: new Date(nowMs).toISOString(),
    };
  }

  // ACTIVE_YEAR1 and ACTIVE_AMC
  if (payload.expiresAtUtc !== null && payload.expiresAtUtc !== undefined) {
    const expiresMs = parseUtcMillis(payload.expiresAtUtc);
    if (expiresMs === null) {
      return {
        valid: false,
        reason: "INVALID_TIMESTAMP",
        licenseStatus,
        entitlements: null,
      };
    }

    if (nowMs > expiresMs) {
      return {
        valid: false,
        reason: "LICENSE_EXPIRED",
        licenseStatus,
        entitlements: null,
      };
    }
  }

  return {
    valid: true,
    licenseStatus,
    entitlements,
    nextLastSeenUtc: new Date(nowMs).toISOString(),
  };
}
