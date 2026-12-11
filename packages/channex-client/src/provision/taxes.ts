import { ConflictError, ValidationError } from "@proffkit/core";
import type { ChannexHttpClient, ChannexHttpResponse } from "../http.js";
import {
  assertChannexDeleteOk,
  assertChannexResponseOk,
  extractChannexResourceId,
  parseChannexInput,
} from "./errors.js";
import { computeChannexSyncHash } from "./hash.js";
import {
  type ChannexTaxInput,
  type ChannexTaxSetInput,
  type ChannexTaxSetPutInput,
  type ChannexTaxSetTaxItem,
  type ChannexValidatedTax,
  type ChannexValidatedTaxSet,
  type ChannexValidatedTaxSetPut,
  NonEmptyIdSchema,
  validateChannexTax,
  validateChannexTaxSet,
  validateChannexTaxSetPut,
} from "./schemas.js";

export interface ChannexTaxMutationResult<T = unknown> {
  readonly id: string;
  readonly payload: ChannexValidatedTax;
  readonly syncHash: string;
  readonly response: ChannexHttpResponse<T>;
}

export interface ChannexParentTaxSetSnapshot {
  id: string;
  property_id?: string;
  title: string;
  currency: string;
  taxes: ChannexTaxSetTaxItem[];
  associated_rate_plan_ids?: string[];
}

export interface DeleteChannexTaxResult<T = unknown> {
  readonly deleted: true;
  readonly id: string;
  readonly updatedTaxSetIds: string[];
  readonly response: ChannexHttpResponse<T>;
}

export interface ChannexTaxSetMutationResult<T = unknown> {
  readonly id: string;
  readonly payload: ChannexValidatedTaxSet | ChannexValidatedTaxSetPut;
  readonly syncHash: string;
  readonly response: ChannexHttpResponse<T>;
}

export interface DeleteChannexTaxSetOptions {
  defaultTaxSetId?: string | null;
}

export interface DeleteChannexTaxSetResult<T = unknown> {
  readonly deleted: true;
  readonly id: string;
  readonly response: ChannexHttpResponse<T>;
}

/**
 * Creates or updates a Channex Tax (`POST /api/v1/taxes` or `PUT /api/v1/taxes/${existingTaxId}`).
 * Enforces strict percent (`currency: null`, `0 < rate <= 100`) vs fixed (`currency` non-null, `rate > 0`)
 * validation and rejects deprecated `applicable_after`/`applicable_before` fields before any fetch.
 */
export async function upsertChannexTax<T = unknown>(
  client: ChannexHttpClient,
  input: ChannexTaxInput,
  existingTaxId?: string | null,
): Promise<ChannexTaxMutationResult<T>> {
  const validated = validateChannexTax(input);
  const syncHash = computeChannexSyncHash(validated);

  if (existingTaxId !== undefined && existingTaxId !== null) {
    const validTaxId = parseChannexInput(
      NonEmptyIdSchema,
      existingTaxId,
      "Invalid Channex tax id",
    );
    const response = assertChannexResponseOk(
      await client.put<T>(`/api/v1/taxes/${encodeURIComponent(validTaxId)}`, {
        tax: validated,
      }),
      "Update Channex tax",
    );
    return {
      id: validTaxId,
      payload: validated,
      syncHash,
      response,
    };
  }

  if (validated.property_id === undefined) {
    throw new ValidationError(
      "property_id is required when creating a Channex tax",
      {
        property_id: ["property_id must be a non-empty Channex property id"],
      },
    );
  }

  const response = assertChannexResponseOk(
    await client.post<T>("/api/v1/taxes", { tax: validated }),
    "Create Channex tax",
  );
  const id = extractChannexResourceId(response.data, "tax");
  return { id, payload: validated, syncHash, response };
}

/**
 * Explicitly updates a Channex Tax Set via `PUT /api/v1/tax_sets/${taxSetId}`.
 * Strictly requires the complete `taxes[]` array in both TypeScript and runtime Zod
 * validation so Channex never wipes omitted tax memberships.
 */
export async function updateChannexTaxSet<T = unknown>(
  client: ChannexHttpClient,
  taxSetId: string,
  input: ChannexTaxSetPutInput,
): Promise<ChannexTaxSetMutationResult<T>> {
  const validTaxSetId = parseChannexInput(
    NonEmptyIdSchema,
    taxSetId,
    "Invalid Channex tax set id",
  );
  const validated = validateChannexTaxSetPut(input);
  const syncHash = computeChannexSyncHash(validated);

  const response = assertChannexResponseOk(
    await client.put<T>(
      `/api/v1/tax_sets/${encodeURIComponent(validTaxSetId)}`,
      { tax_set: validated },
    ),
    "Update Channex tax set",
  );

  return {
    id: validTaxSetId,
    payload: validated,
    syncHash,
    response,
  };
}

/**
 * Creates or updates a Channex Tax Set (`POST /api/v1/tax_sets` or `PUT /api/v1/tax_sets/${existingTaxSetId}`).
 */
export async function upsertChannexTaxSet<T = unknown>(
  client: ChannexHttpClient,
  input: ChannexTaxSetInput,
  existingTaxSetId?: string | null,
): Promise<ChannexTaxSetMutationResult<T>> {
  if (existingTaxSetId !== undefined && existingTaxSetId !== null) {
    return updateChannexTaxSet<T>(client, existingTaxSetId, input);
  }

  const validated = validateChannexTaxSet(input);
  if (validated.property_id === undefined) {
    throw new ValidationError(
      "property_id is required when creating a Channex tax set",
      {
        property_id: ["property_id must be a non-empty Channex property id"],
      },
    );
  }

  const syncHash = computeChannexSyncHash(validated);
  const response = assertChannexResponseOk(
    await client.post<T>("/api/v1/tax_sets", { tax_set: validated }),
    "Create Channex tax set",
  );
  const id = extractChannexResourceId(response.data, "tax_set");
  return { id, payload: validated, syncHash, response };
}

/**
 * Safely deletes a Channex Tax:
 * 1. For every parent Tax Set referencing `taxId`, FIRST issues `PUT /api/v1/tax_sets/${set.id}`
 *    with the complete remaining `taxes[]` array (omitting `taxId`).
 * 2. ONLY AFTER all parent Tax Set detach updates succeed, calls `DELETE /api/v1/taxes/${taxId}`.
 */
export async function deleteChannexTax<T = unknown>(
  client: ChannexHttpClient,
  taxId: string,
  parentTaxSets: ReadonlyArray<ChannexParentTaxSetSnapshot>,
): Promise<DeleteChannexTaxResult<T>> {
  const validTaxId = parseChannexInput(
    NonEmptyIdSchema,
    taxId,
    "Invalid Channex tax id",
  );

  const updatedTaxSetIds: string[] = [];

  for (const parentSet of parentTaxSets) {
    const referencesTax = parentSet.taxes.some(
      (item) => item.id === validTaxId,
    );
    if (!referencesTax) {
      continue;
    }

    const remainingTaxes = parentSet.taxes.filter(
      (item) => item.id !== validTaxId,
    );

    const putInput: ChannexTaxSetPutInput = {
      title: parentSet.title,
      currency: parentSet.currency,
      taxes: remainingTaxes,
      ...(parentSet.property_id !== undefined
        ? { property_id: parentSet.property_id }
        : {}),
      ...(parentSet.associated_rate_plan_ids !== undefined
        ? { associated_rate_plan_ids: parentSet.associated_rate_plan_ids }
        : {}),
    };

    await updateChannexTaxSet(client, parentSet.id, putInput);
    updatedTaxSetIds.push(parentSet.id);
  }

  const response = assertChannexDeleteOk(
    await client.delete<T>(`/api/v1/taxes/${encodeURIComponent(validTaxId)}`),
    "tax",
  );

  return {
    deleted: true,
    id: validTaxId,
    updatedTaxSetIds,
    response,
  };
}

/**
 * Deletes a Channex Tax Set via `DELETE /api/v1/tax_sets/${taxSetId}`.
 * - Local guard: if `taxSetId === options?.defaultTaxSetId`, throws `ConflictError` (409) with 0 fetches.
 * - Remote guard: translates Channex 422 (locked default tax set) to `ConflictError` (409).
 */
export async function deleteChannexTaxSet<T = unknown>(
  client: ChannexHttpClient,
  taxSetId: string,
  options?: DeleteChannexTaxSetOptions,
): Promise<DeleteChannexTaxSetResult<T>> {
  const validTaxSetId = parseChannexInput(
    NonEmptyIdSchema,
    taxSetId,
    "Invalid Channex tax set id",
  );

  if (
    options?.defaultTaxSetId !== undefined &&
    options.defaultTaxSetId !== null &&
    options.defaultTaxSetId === validTaxSetId
  ) {
    throw new ConflictError(
      "Cannot delete the property's locked default Channex tax set",
      {
        taxSetId: [
          `Tax set "${validTaxSetId}" is configured as the property's default tax set and cannot be deleted`,
        ],
      },
      "DEFAULT_TAX_SET_LOCKED",
    );
  }

  const response = assertChannexDeleteOk(
    await client.delete<T>(
      `/api/v1/tax_sets/${encodeURIComponent(validTaxSetId)}`,
    ),
    "tax_set",
    "DEFAULT_TAX_SET_LOCKED",
  );

  return {
    deleted: true,
    id: validTaxSetId,
    response,
  };
}
