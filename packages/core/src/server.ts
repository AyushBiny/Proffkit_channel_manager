import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError, ValidationError } from "./errors.js";

export * from "./security/ed25519.js";
export * from "./security/encryption-vault.js";
export * from "./security/password.js";

/**
 * Node-only cryptographic helpers (`@proffkit/core/server`).
 * Never import or re-export this module from `@proffkit/core` root `"."`.
 */

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomTokenHex(byteLength = 32): string {
  if (!Number.isInteger(byteLength) || byteLength <= 0 || byteLength > 1024) {
    throw new ValidationError("Invalid token byte length", {
      byteLength: ["byteLength must be an integer between 1 and 1024"],
    });
  }
  return randomBytes(byteLength).toString("hex");
}

export function timingSafeEqualHex(leftHex: string, rightHex: string): boolean {
  const leftBuf = Buffer.from(leftHex, "utf8");
  const rightBuf = Buffer.from(rightHex, "utf8");
  if (leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

/**
 * Legacy placeholder contract retained for backwards compatibility.
 * Prefer `generateLicenseKeyPair`, `signOfflineLicense`, and `verifyOfflineLicense`.
 */
export interface Ed25519VerificationRequest {
  payload: string | Uint8Array;
  signatureBase64: string;
  publicKeyPem: string;
}

export function verifyEd25519LicenseStub(
  _request: Ed25519VerificationRequest,
): boolean {
  throw new AppError(
    501,
    "NOT_IMPLEMENTED",
    "Use verifyOfflineLicense from @proffkit/core/server",
  );
}

/**
 * Phase 1/02 placeholder contract for AES-256-GCM encryption vault envelopes.
 */
export interface VaultCiphertextEnvelope {
  algorithm: "aes-256-gcm";
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
  keyVersion: number;
}

export function encryptVaultSecretStub(
  _plaintext: string,
  _masterKeyHex: string,
): VaultCiphertextEnvelope {
  throw new AppError(
    501,
    "NOT_IMPLEMENTED",
    "AES-256-GCM encryption vault is scheduled for Phase 1/02",
  );
}
