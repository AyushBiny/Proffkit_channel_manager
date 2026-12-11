/**
 * Native Node.js `scrypt` password hashing and verification entry point.
 * Strictly re-exported only through `@proffkit/core/server` (never `@proffkit/core` root `"."`).
 */
export { hashPassword, verifyPassword } from "./password.server.js";
