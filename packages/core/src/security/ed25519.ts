/**
 * Ed25519 offline license signing and verification entry point.
 * Strictly re-exported only through `@proffkit/core/server` (never `@proffkit/core` root `"."`).
 */
export {
  canonicalizeJson,
  generateLicenseKeyPair,
  type LicenseKeyPair,
  type OfflineLicensePayload,
  type SignedOfflineLicense,
  signOfflineLicense,
  verifyOfflineLicense,
} from "./ed25519.server.js";
