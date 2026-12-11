import type { ChannexHttpClient, ChannexHttpResponse } from "../http.js";
import {
  assertChannexDeleteOk,
  assertChannexResponseOk,
  extractChannexResourceId,
  parseChannexInput,
} from "./errors.js";
import { computeChannexSyncHash } from "./hash.js";
import {
  buildLockedChannexPropertySettings,
  type ChannexLockedPropertySettings,
  type ChannexPropertyInput,
  type ChannexValidatedProperty,
  NonEmptyIdSchema,
  validateChannexProperty,
} from "./schemas.js";

export interface ChannexPropertyWirePayload {
  title: string;
  property_type: ChannexValidatedProperty["property_type"];
  currency: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zip_code: string;
  country: string;
  timezone: string;
  latitude: string;
  longitude: string;
  website?: string | null;
  hotel_policy_id?: string | null;
  group_id?: string;
  settings: ChannexLockedPropertySettings;
}

export interface ChannexPropertyMutationResult<T = unknown> {
  readonly id: string;
  readonly payload: ChannexPropertyWirePayload;
  readonly syncHash: string;
  readonly response: ChannexHttpResponse<T>;
}

export interface ChannexOptionEntry {
  id: string;
  type?: string;
  attributes: {
    id?: string;
    title: string;
    [key: string]: unknown;
  };
}

export interface ChannexOptionsEnvelope {
  data?: ChannexOptionEntry[];
  meta?: {
    total?: number;
    limit?: number;
    page?: number;
  };
}

export interface ChannexOptionsListResult {
  readonly items: ChannexOptionEntry[];
  readonly response: ChannexHttpResponse<ChannexOptionsEnvelope>;
}

export interface DeleteChannexEntityOptions {
  /**
   * Must NEVER default to `true`. Only when explicitly set to `true` is
   * `?force=true` appended to the DELETE request.
   */
  force?: boolean;
}

export interface DeleteChannexEntityResult<T = unknown> {
  readonly deleted: true;
  readonly id: string;
  readonly response: ChannexHttpResponse<T>;
}

function buildPropertyWirePayload(
  validated: ChannexValidatedProperty,
  groupId?: string,
): ChannexPropertyWirePayload {
  const minPrice = validated.min_price ?? validated.settings?.min_price;
  const maxPrice = validated.max_price ?? validated.settings?.max_price;

  const settings = buildLockedChannexPropertySettings({
    ...(minPrice !== undefined ? { min_price: minPrice } : {}),
    ...(maxPrice !== undefined ? { max_price: maxPrice } : {}),
  });

  const payload: ChannexPropertyWirePayload = {
    title: validated.title,
    property_type: validated.property_type,
    currency: validated.currency,
    email: validated.email,
    phone: validated.phone,
    address: validated.address,
    city: validated.city,
    state: validated.state,
    zip_code: validated.zip_code,
    country: validated.country,
    timezone: validated.timezone,
    latitude: validated.latitude,
    longitude: validated.longitude,
    settings,
  };

  if (validated.website !== undefined) {
    payload.website = validated.website;
  }
  if (validated.hotel_policy_id !== undefined) {
    payload.hotel_policy_id = validated.hotel_policy_id;
  }
  if (groupId !== undefined) {
    payload.group_id = groupId;
  }

  return payload;
}

/**
 * Creates a Channex Property via `POST /api/v1/properties`.
 * - Runs full pre-flight Zod validation (0 fetches on invalid input).
 * - Always attaches `group_id: client.config.defaultGroupId` on POST ONLY.
 * - Forces all locked safety settings (`allow_availability_autoupdate_on_modification: false`,
 *   `allow_availability_autoupdate_on_cancellation: false`, `allow_availability_autoupdate_on_confirmation: true`,
 *   `min_stay_type: "both"`, `state_length: 365`, `cut_off_time: null`, `cut_off_days: null`, `max_day_advance: null`).
 */
export async function createChannexProperty<T = unknown>(
  client: ChannexHttpClient,
  input: ChannexPropertyInput,
): Promise<ChannexPropertyMutationResult<T>> {
  const validated = validateChannexProperty(input);
  const wirePayload = buildPropertyWirePayload(
    validated,
    client.config.defaultGroupId,
  );
  const syncHash = computeChannexSyncHash(wirePayload);

  const response = assertChannexResponseOk(
    await client.post<T>("/api/v1/properties", { property: wirePayload }),
    "Create Channex property",
  );

  const id = extractChannexResourceId(response.data, "property");
  return { id, payload: wirePayload, syncHash, response };
}

/**
 * Updates an existing Channex Property via `PUT /api/v1/properties/${propertyId}`.
 * - Strictly omits `group_id` on PUT.
 * - Forces all locked safety settings on every update.
 */
export async function updateChannexProperty<T = unknown>(
  client: ChannexHttpClient,
  propertyId: string,
  input: ChannexPropertyInput,
): Promise<ChannexPropertyMutationResult<T>> {
  const validPropertyId = parseChannexInput(
    NonEmptyIdSchema,
    propertyId,
    "Invalid Channex property id",
  );
  const validated = validateChannexProperty(input);
  // Strictly omit group_id on PUT
  const wirePayload = buildPropertyWirePayload(validated, undefined);
  const syncHash = computeChannexSyncHash(wirePayload);

  const response = assertChannexResponseOk(
    await client.put<T>(
      `/api/v1/properties/${encodeURIComponent(validPropertyId)}`,
      { property: wirePayload },
    ),
    "Update Channex property",
  );

  return {
    id: validPropertyId,
    payload: wirePayload,
    syncHash,
    response,
  };
}

/**
 * Lists lightweight Channex property options via `GET /api/v1/properties/options`.
 */
export async function listChannexPropertyOptions(
  client: ChannexHttpClient,
): Promise<ChannexOptionsListResult> {
  const response = assertChannexResponseOk(
    await client.get<ChannexOptionsEnvelope>("/api/v1/properties/options"),
    "List Channex property options",
  );
  const items = Array.isArray(response.data?.data) ? response.data.data : [];
  return { items, response };
}

/**
 * Deletes a Channex property via `DELETE /api/v1/properties/${propertyId}`.
 * Never defaults `force` to `true` and maps Channex 422 mapped-channel errors
 * to `ConflictError` (409) without retrying.
 */
export async function deleteChannexProperty<T = unknown>(
  client: ChannexHttpClient,
  propertyId: string,
  options?: DeleteChannexEntityOptions,
): Promise<DeleteChannexEntityResult<T>> {
  const validPropertyId = parseChannexInput(
    NonEmptyIdSchema,
    propertyId,
    "Invalid Channex property id",
  );
  const query = options?.force === true ? "?force=true" : "";
  const response = assertChannexDeleteOk(
    await client.delete<T>(
      `/api/v1/properties/${encodeURIComponent(validPropertyId)}${query}`,
    ),
    "property",
  );
  return { deleted: true, id: validPropertyId, response };
}
