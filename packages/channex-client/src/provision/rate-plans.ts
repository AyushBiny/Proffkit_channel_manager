import type { ChannexHttpClient, ChannexHttpResponse } from "../http.js";
import {
  assertChannexDeleteOk,
  assertChannexResponseOk,
  extractChannexResourceId,
  parseChannexInput,
} from "./errors.js";
import { computeChannexSyncHash } from "./hash.js";
import type {
  ChannexOptionsEnvelope,
  ChannexOptionsListResult,
  DeleteChannexEntityOptions,
  DeleteChannexEntityResult,
} from "./properties.js";
import {
  type ChannexRatePlanImmutableSnapshot,
  type ChannexRatePlanInput,
  type ChannexValidatedRatePlan,
  NonEmptyIdSchema,
  validateChannexRatePlan,
  validateRatePlanUpdateImmutability,
} from "./schemas.js";

export interface ExistingChannexRatePlanContext {
  id: string;
  immutableSnapshot: ChannexRatePlanImmutableSnapshot;
  occAdults?: number;
}

export interface UpsertChannexRatePlanOptions {
  occAdults?: number;
}

export interface ChannexRatePlanMutationResult<T = unknown> {
  readonly id: string;
  readonly payload: ChannexValidatedRatePlan;
  readonly syncHash: string;
  readonly response: ChannexHttpResponse<T>;
}

/**
 * Creates or updates a Channex Rate Plan (`POST /api/v1/rate_plans` or
 * `PUT /api/v1/rate_plans/${existing.id}`).
 * - Validates with Rate Plan schema (including `occAdults` context, unique occupancies,
 *   exactly one `is_primary: true`, and `decrease_by_percent < 100`).
 * - On update, enforces `validateRatePlanUpdateImmutability()` BEFORE any PUT call
 *   (0 fetches on immutable field mutation).
 */
export async function upsertChannexRatePlan<T = unknown>(
  client: ChannexHttpClient,
  input: ChannexRatePlanInput,
  existing?: ExistingChannexRatePlanContext | null,
  options?: UpsertChannexRatePlanOptions,
): Promise<ChannexRatePlanMutationResult<T>> {
  const occAdults = options?.occAdults ?? existing?.occAdults;
  const validated = validateChannexRatePlan(
    input,
    occAdults !== undefined ? { occAdults } : undefined,
  );
  const syncHash = computeChannexSyncHash(validated);

  if (existing !== undefined && existing !== null) {
    const validRatePlanId = parseChannexInput(
      NonEmptyIdSchema,
      existing.id,
      "Invalid Channex rate plan id",
    );

    validateRatePlanUpdateImmutability(existing.immutableSnapshot, validated);

    const response = assertChannexResponseOk(
      await client.put<T>(
        `/api/v1/rate_plans/${encodeURIComponent(validRatePlanId)}`,
        { rate_plan: validated },
      ),
      "Update Channex rate plan",
    );

    return {
      id: validRatePlanId,
      payload: validated,
      syncHash,
      response,
    };
  }

  const response = assertChannexResponseOk(
    await client.post<T>("/api/v1/rate_plans", { rate_plan: validated }),
    "Create Channex rate plan",
  );
  const id = extractChannexResourceId(response.data, "rate_plan");
  return { id, payload: validated, syncHash, response };
}

/**
 * Deletes a Channex Rate Plan via `DELETE /api/v1/rate_plans/${ratePlanId}`.
 * NEVER defaults `force` to `true`, translates Channex 422 to `ConflictError` (409),
 * and NEVER retries with `force=true`.
 */
export async function deleteChannexRatePlan<T = unknown>(
  client: ChannexHttpClient,
  ratePlanId: string,
  options?: DeleteChannexEntityOptions,
): Promise<DeleteChannexEntityResult<T>> {
  const validRatePlanId = parseChannexInput(
    NonEmptyIdSchema,
    ratePlanId,
    "Invalid Channex rate plan id",
  );
  const query = options?.force === true ? "?force=true" : "";
  const response = assertChannexDeleteOk(
    await client.delete<T>(
      `/api/v1/rate_plans/${encodeURIComponent(validRatePlanId)}${query}`,
    ),
    "rate_plan",
  );
  return { deleted: true, id: validRatePlanId, response };
}

/**
 * Lists lightweight Channex rate plan options via `GET /api/v1/rate_plans/options`
 * (optionally filtered by `filter[property_id]`).
 */
export async function listChannexRatePlanOptions(
  client: ChannexHttpClient,
  propertyId?: string,
): Promise<ChannexOptionsListResult> {
  let path = "/api/v1/rate_plans/options";
  if (propertyId !== undefined) {
    const validPropertyId = parseChannexInput(
      NonEmptyIdSchema,
      propertyId,
      "Invalid Channex property id filter",
    );
    path = `${path}?filter[property_id]=${encodeURIComponent(validPropertyId)}`;
  }

  const response = assertChannexResponseOk(
    await client.get<ChannexOptionsEnvelope>(path),
    "List Channex rate plan options",
  );
  const items = Array.isArray(response.data?.data) ? response.data.data : [];
  return { items, response };
}
