import { generateKeyPairSync, sign, verify } from "node:crypto";
import type { LicenseStatus } from "../entitlements.js";
import { ValidationError } from "../errors.js";

export interface LicenseKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface OfflineLicensePayload {
  hotelId: string;
  licenseStatus: LicenseStatus;
  maxRooms: number;
  issuedAtUtc: string;
  expiresAtUtc: string | null;
  [key: string]: unknown;
}

export interface SignedOfflineLicense<
  TPayload extends object = OfflineLicensePayload,
> {
  payload: TPayload;
  signatureBase64: string;
  algorithm: "ed25519";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeForCanonicalJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : normalizeForCanonicalJson(item),
    );
  }

  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const prop = record[key];
    if (prop !== undefined) {
      sorted[key] = normalizeForCanonicalJson(prop);
    }
  }
  return sorted;
}

/**
 * Produces deterministic canonical JSON with recursively lexicographically sorted object keys.
 */
export function canonicalizeJson(value: unknown): string {
  const serialized = JSON.stringify(normalizeForCanonicalJson(value));
  if (serialized === undefined) {
    throw new ValidationError(
      "Payload cannot be serialized to canonical JSON",
      {
        payload: ["Payload must be JSON-serializable"],
      },
    );
  }
  return serialized;
}

/**
 * Generates an Ed25519 SPKI/PKCS8 PEM key pair for offline desktop license signing and verification.
 */
export function generateLicenseKeyPair(): LicenseKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: {
      type: "spki",
      format: "pem",
    },
    privateKeyEncoding: {
      type: "pkcs8",
      format: "pem",
    },
  });

  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

/**
 * Signs an offline license payload using Ed25519 over deterministic canonical JSON.
 */
export function signOfflineLicense<TPayload extends object>(
  payload: TPayload,
  privateKeyPem: string,
): SignedOfflineLicense<TPayload> {
  if (!isPlainRecord(payload)) {
    throw new ValidationError("Offline license payload must be an object", {
      payload: ["Expected a non-null JSON object"],
    });
  }

  if (typeof privateKeyPem !== "string" || privateKeyPem.trim().length === 0) {
    throw new ValidationError("Ed25519 private key PEM is required", {
      privateKeyPem: ["Expected a non-empty PEM string"],
    });
  }

  const canonical = canonicalizeJson(payload);
  const signature = sign(null, Buffer.from(canonical, "utf8"), privateKeyPem);

  return {
    payload,
    signatureBase64: signature.toString("base64"),
    algorithm: "ed25519",
  };
}

/**
 * Verifies a signed offline license payload against an Ed25519 public key PEM.
 * Never throws on tampered payloads, corrupted signatures, or malformed keys; safely returns `false`.
 */
export function verifyOfflineLicense(
  signedPayload: unknown,
  publicKeyPem: string,
): boolean {
  if (!isPlainRecord(signedPayload)) {
    return false;
  }

  if (typeof publicKeyPem !== "string" || publicKeyPem.trim().length === 0) {
    return false;
  }

  const { payload, signatureBase64, algorithm } = signedPayload;

  if (!isPlainRecord(payload)) {
    return false;
  }

  if (typeof signatureBase64 !== "string" || signatureBase64.length === 0) {
    return false;
  }

  if (algorithm !== undefined && algorithm !== "ed25519") {
    return false;
  }

  try {
    const signatureBuf = Buffer.from(signatureBase64, "base64");
    // Enforce exact 64-byte Ed25519 signature and canonical base64 encoding so any 1-char tamper fails.
    if (
      signatureBuf.length !== 64 ||
      signatureBuf.toString("base64") !== signatureBase64
    ) {
      return false;
    }

    const canonical = canonicalizeJson(payload);
    return verify(
      null,
      Buffer.from(canonical, "utf8"),
      publicKeyPem,
      signatureBuf,
    );
  } catch {
    return false;
  }
}
