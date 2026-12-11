/**
 * AES-256-GCM encryption vault entry point.
 * Strictly re-exported only through `@proffkit/core/server` (never `@proffkit/core` root `"."`).
 */
export { decryptSecret, encryptSecret } from "./encryption-vault.server.js";
