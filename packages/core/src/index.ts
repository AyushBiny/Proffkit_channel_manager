import type { z } from "zod";
import { ValidationError } from "./errors.js";

export * from "./auth/roles.js";
export * from "./contracts.js";
export * from "./date.js";
export * from "./entitlements.js";
export * from "./errors.js";
export * from "./money.js";
export * from "./pms/dorm.js";

/**
 * Forces untrusted `unknown` input (including raw JSON strings) through a Zod schema,
 * throwing a 422 `ValidationError` with per-field string arrays on any parse/validation failure.
 */
export function parseUntrustedJson<T>(raw: unknown, schema: z.ZodType<T>): T {
  let candidate: unknown = raw;

  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch (err) {
      throw new ValidationError("Malformed JSON payload", {
        _root: [err instanceof Error ? err.message : "Invalid JSON syntax"],
      });
    }
  }

  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    const details: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.length > 0 ? issue.path.join(".") : "_root";
      const existing = details[key];
      if (existing !== undefined) {
        existing.push(issue.message);
      } else {
        details[key] = [issue.message];
      }
    }
    throw new ValidationError("Validation failed", details);
  }

  return parsed.data;
}
