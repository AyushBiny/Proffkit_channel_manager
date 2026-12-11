import { ValidationError } from "@proffkit/core";
import type { ChannexHttpClient, ChannexHttpResponse } from "../http.js";
import {
  assertChannexResponseOk,
  extractChannexResourceId,
  parseChannexInput,
} from "./errors.js";
import { computeChannexSyncHash } from "./hash.js";
import {
  type ChannexHotelPolicyInput,
  type ChannexValidatedHotelPolicy,
  NonEmptyIdSchema,
  validateChannexHotelPolicy,
} from "./schemas.js";

export type ChannexCreateHotelPolicyInput = ChannexHotelPolicyInput & {
  property_id: string;
};

export interface ChannexHotelPolicyCreateResult<
  TPolicy = unknown,
  TBacklink = unknown,
> {
  readonly id: string;
  readonly propertyId: string;
  readonly payload: ChannexValidatedHotelPolicy;
  readonly syncHash: string;
  readonly response: ChannexHttpResponse<TPolicy>;
  readonly backlinkResponse: ChannexHttpResponse<TBacklink>;
}

export interface ChannexHotelPolicyUpdateOptions {
  /**
   * When `true` and `input.property_id` is supplied, also issues
   * `PUT /api/v1/properties/${property_id}` with `{ property: { hotel_policy_id: policyId } }`.
   */
  ensureBacklink?: boolean;
}

export interface ChannexHotelPolicyUpdateResult<
  TPolicy = unknown,
  TBacklink = unknown,
> {
  readonly id: string;
  readonly payload: ChannexValidatedHotelPolicy;
  readonly syncHash: string;
  readonly response: ChannexHttpResponse<TPolicy>;
  readonly backlinkResponse?: ChannexHttpResponse<TBacklink>;
}

/**
 * Creates a Channex Hotel Policy (OpenAPI 3.1.0) via `POST /api/v1/hotel_policies`
 * and IMMEDIATELY back-links it onto the parent Property via
 * `PUT /api/v1/properties/${property_id}` with `{ property: { hotel_policy_id: createdId } }`.
 */
export async function createChannexHotelPolicy<
  TPolicy = unknown,
  TBacklink = unknown,
>(
  client: ChannexHttpClient,
  input: ChannexCreateHotelPolicyInput,
): Promise<ChannexHotelPolicyCreateResult<TPolicy, TBacklink>> {
  const validated = validateChannexHotelPolicy(input);
  if (validated.property_id === undefined) {
    throw new ValidationError(
      "property_id is required to create and back-link a Channex hotel policy",
      {
        property_id: [
          "property_id must be a non-empty Channex property identifier",
        ],
      },
    );
  }

  const propertyId = validated.property_id;
  const syncHash = computeChannexSyncHash(validated);

  const response = assertChannexResponseOk(
    await client.post<TPolicy>("/api/v1/hotel_policies", {
      hotel_policy: validated,
    }),
    "Create Channex hotel policy",
  );

  const createdId = extractChannexResourceId(response.data, "hotel_policy");

  const backlinkResponse = assertChannexResponseOk(
    await client.put<TBacklink>(
      `/api/v1/properties/${encodeURIComponent(propertyId)}`,
      {
        property: {
          hotel_policy_id: createdId,
        },
      },
    ),
    "Back-link Channex hotel policy to property",
  );

  return {
    id: createdId,
    propertyId,
    payload: validated,
    syncHash,
    response,
    backlinkResponse,
  };
}

/**
 * Updates an existing Channex Hotel Policy via `PUT /api/v1/hotel_policies/${policyId}`.
 * Optionally ensures the property back-link if `options?.ensureBacklink` is true and
 * `input.property_id` is provided.
 */
export async function updateChannexHotelPolicy<
  TPolicy = unknown,
  TBacklink = unknown,
>(
  client: ChannexHttpClient,
  policyId: string,
  input: ChannexHotelPolicyInput,
  options?: ChannexHotelPolicyUpdateOptions,
): Promise<ChannexHotelPolicyUpdateResult<TPolicy, TBacklink>> {
  const validPolicyId = parseChannexInput(
    NonEmptyIdSchema,
    policyId,
    "Invalid Channex hotel policy id",
  );
  const validated = validateChannexHotelPolicy(input);
  const syncHash = computeChannexSyncHash(validated);

  const response = assertChannexResponseOk(
    await client.put<TPolicy>(
      `/api/v1/hotel_policies/${encodeURIComponent(validPolicyId)}`,
      {
        hotel_policy: validated,
      },
    ),
    "Update Channex hotel policy",
  );

  if (options?.ensureBacklink === true && validated.property_id !== undefined) {
    const backlinkResponse = assertChannexResponseOk(
      await client.put<TBacklink>(
        `/api/v1/properties/${encodeURIComponent(validated.property_id)}`,
        {
          property: {
            hotel_policy_id: validPolicyId,
          },
        },
      ),
      "Ensure Channex hotel policy back-link on property",
    );

    return {
      id: validPolicyId,
      payload: validated,
      syncHash,
      response,
      backlinkResponse,
    };
  }

  return {
    id: validPolicyId,
    payload: validated,
    syncHash,
    response,
  };
}
