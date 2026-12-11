import { createHash } from "node:crypto";
import { ValidationError } from "@proffkit/core";

function canonicalizeValue(
  value: unknown,
  path: string,
  seen: WeakSet<object>,
): string {
  if (typeof value === "bigint") {
    throw new ValidationError(
      "Raw BigInt values are not supported in Channex sync payloads",
      {
        [path]: [
          "Convert BigInt minor units to decimal strings (e.g. formatChannexDecimal) before hashing",
        ],
      },
    );
  }

  if (value === null || value === undefined) {
    return "null";
  }

  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ValidationError("Non-finite numbers cannot be hashed", {
        [path]: [`Received non-finite number: ${String(value)}`],
      });
    }
    return JSON.stringify(value);
  }

  if (typeof value === "function" || typeof value === "symbol") {
    throw new ValidationError(
      "Non-JSON-serializable value cannot be hashed for Channex sync",
      {
        [path]: [`Unsupported value type: ${typeof value}`],
      },
    );
  }

  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }

  if (typeof value === "object") {
    if (seen.has(value)) {
      throw new ValidationError("Circular reference detected in sync payload", {
        [path]: [
          "Channex sync payloads must be acyclic JSON-compatible values",
        ],
      });
    }

    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i];
          const itemPath = `${path}[${i}]`;
          if (item === undefined) {
            items.push("null");
          } else {
            items.push(canonicalizeValue(item, itemPath, seen));
          }
        }
        return `[${items.join(",")}]`;
      }

      const record = value as Record<string, unknown>;
      const sortedKeys = Object.keys(record).sort();
      const pairs: string[] = [];

      for (const key of sortedKeys) {
        const propVal = record[key];
        if (propVal === undefined) {
          continue;
        }
        const propPath = path === "_root" ? key : `${path}.${key}`;
        pairs.push(
          `${JSON.stringify(key)}:${canonicalizeValue(propVal, propPath, seen)}`,
        );
      }

      return `{${pairs.join(",")}}`;
    } finally {
      seen.delete(value);
    }
  }

  return JSON.stringify(value);
}

/**
 * Serializes a Channex payload into deterministic canonical JSON with
 * recursively sorted object keys at every depth while strictly preserving
 * array element order. Rejects raw `bigint` with a 422 `ValidationError`.
 */
export function canonicalizeChannexPayload(payload: unknown): string {
  return canonicalizeValue(payload, "_root", new WeakSet<object>());
}

/**
 * Computes a deterministic 64-character lowercase SHA-256 hex digest over
 * the canonical recursively key-sorted JSON representation of `payload`.
 * Server-only (uses `node:crypto`).
 */
export function computeChannexSyncHash(payload: unknown): string {
  const canonical = canonicalizeChannexPayload(payload);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export interface ChannexPayloadChangeCheck {
  readonly changed: boolean;
  readonly syncHash: string;
}

/**
 * Computes the canonical sync hash and reports whether it differs from `existingSyncHash`.
 */
export function hasChannexPayloadChanged(
  payload: unknown,
  existingSyncHash?: string | null,
): ChannexPayloadChangeCheck {
  const syncHash = computeChannexSyncHash(payload);
  return {
    changed: existingSyncHash !== syncHash,
    syncHash,
  };
}

export interface SyncEntityToChannexParams<TPayload, TResult = unknown> {
  existingId?: string | null;
  existingSyncHash?: string | null;
  payload: TPayload;
  create: (
    payload: TPayload,
    syncHash: string,
  ) => Promise<{ id: string; response?: TResult }>;
  update: (
    existingId: string,
    payload: TPayload,
    syncHash: string,
  ) => Promise<{ id?: string; response?: TResult }>;
}

export interface SyncEntityToChannexResult<TResult = unknown> {
  readonly action: "created" | "updated" | "skipped";
  readonly id: string;
  readonly syncHash: string;
  readonly skipped: boolean;
  readonly response?: TResult;
}

/**
 * Idempotent Channex sync gate: computes `computeChannexSyncHash(payload)` and
 * skips all HTTP calls (`action: "skipped"`, 0 fetches) whenever `existingId`
 * is present and `existingSyncHash` matches the newly computed hash.
 */
export async function syncEntityToChannex<TPayload, TResult = unknown>(
  params: SyncEntityToChannexParams<TPayload, TResult>,
): Promise<SyncEntityToChannexResult<TResult>> {
  const syncHash = computeChannexSyncHash(params.payload);
  const existingId = params.existingId?.trim();

  if (existingId && params.existingSyncHash === syncHash) {
    return {
      action: "skipped",
      id: existingId,
      syncHash,
      skipped: true,
    };
  }

  if (existingId) {
    const updated = await params.update(existingId, params.payload, syncHash);
    return {
      action: "updated",
      id: updated.id ?? existingId,
      syncHash,
      skipped: false,
      response: updated.response,
    };
  }

  const created = await params.create(params.payload, syncHash);
  return {
    action: "created",
    id: created.id,
    syncHash,
    skipped: false,
    response: created.response,
  };
}
