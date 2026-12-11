import { ValidationError } from "@proffkit/core";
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
  type ChannexRoomKind,
  type ChannexRoomTypeInput,
  type ChannexValidatedRoomType,
  NonEmptyIdSchema,
  validateChannexRoomType,
} from "./schemas.js";

export interface ChannexRoomTypeWirePayload {
  property_id?: string;
  title: string;
  room_kind: ChannexRoomKind;
  count_of_rooms: number;
  occ_adults: number;
  occ_children: number;
  occ_infants: number;
  default_occupancy?: number;
  capacity?: number | null;
  codes?: {
    pms?: string;
    [key: string]: unknown;
  };
}

export interface ChannexRoomTypeMutationResult<T = unknown> {
  readonly id: string;
  readonly payload: ChannexRoomTypeWirePayload;
  readonly syncHash: string;
  readonly response: ChannexHttpResponse<T>;
}

function buildRoomTypeWirePayload(
  validated: ChannexValidatedRoomType,
): ChannexRoomTypeWirePayload {
  const payload: ChannexRoomTypeWirePayload = {
    title: validated.title,
    room_kind: validated.room_kind,
    count_of_rooms: validated.count_of_rooms,
    occ_adults: validated.occ_adults,
    occ_children: validated.occ_children,
    occ_infants: validated.occ_infants,
  };

  if (validated.property_id !== undefined) {
    payload.property_id = validated.property_id;
  }
  if (validated.default_occupancy !== undefined) {
    payload.default_occupancy = validated.default_occupancy;
  }
  if (validated.capacity !== undefined) {
    payload.capacity = validated.capacity;
  }

  const pmsCode =
    validated.pmsRoomTypeId ?? validated.roomTypeId ?? validated.codes?.pms;
  if (pmsCode !== undefined) {
    payload.codes = {
      ...validated.codes,
      pms: pmsCode,
    };
  } else if (validated.codes !== undefined) {
    payload.codes = { ...validated.codes };
  }

  return payload;
}

/**
 * Creates or updates a Channex Room Type (`POST /api/v1/room_types` or
 * `PUT /api/v1/room_types/${existingRoomTypeId}`).
 * - Enforces dorm validation (`room_kind === "dorm"` -> `capacity >= 1` and `occ_adults === 1`).
 * - Populates `codes: { pms: input.pmsRoomTypeId ?? input.roomTypeId }`.
 */
export async function upsertChannexRoomType<T = unknown>(
  client: ChannexHttpClient,
  input: ChannexRoomTypeInput,
  existingRoomTypeId?: string | null,
): Promise<ChannexRoomTypeMutationResult<T>> {
  const validated = validateChannexRoomType(input);
  const wirePayload = buildRoomTypeWirePayload(validated);
  const syncHash = computeChannexSyncHash(wirePayload);

  if (existingRoomTypeId !== undefined && existingRoomTypeId !== null) {
    const validRoomTypeId = parseChannexInput(
      NonEmptyIdSchema,
      existingRoomTypeId,
      "Invalid Channex room type id",
    );
    const response = assertChannexResponseOk(
      await client.put<T>(
        `/api/v1/room_types/${encodeURIComponent(validRoomTypeId)}`,
        { room_type: wirePayload },
      ),
      "Update Channex room type",
    );
    return {
      id: validRoomTypeId,
      payload: wirePayload,
      syncHash,
      response,
    };
  }

  if (wirePayload.property_id === undefined) {
    throw new ValidationError(
      "property_id is required when creating a Channex room type",
      {
        property_id: ["property_id must be a non-empty Channex property id"],
      },
    );
  }

  const response = assertChannexResponseOk(
    await client.post<T>("/api/v1/room_types", { room_type: wirePayload }),
    "Create Channex room type",
  );
  const id = extractChannexResourceId(response.data, "room_type");
  return { id, payload: wirePayload, syncHash, response };
}

/**
 * Deletes a Channex Room Type via `DELETE /api/v1/room_types/${roomTypeId}`.
 * NEVER defaults `force` to `true`, translates Channex 422 mapped-channel errors
 * to `ConflictError` (409), and NEVER retries with `force=true`.
 */
export async function deleteChannexRoomType<T = unknown>(
  client: ChannexHttpClient,
  roomTypeId: string,
  options?: DeleteChannexEntityOptions,
): Promise<DeleteChannexEntityResult<T>> {
  const validRoomTypeId = parseChannexInput(
    NonEmptyIdSchema,
    roomTypeId,
    "Invalid Channex room type id",
  );
  const query = options?.force === true ? "?force=true" : "";
  const response = assertChannexDeleteOk(
    await client.delete<T>(
      `/api/v1/room_types/${encodeURIComponent(validRoomTypeId)}${query}`,
    ),
    "room_type",
  );
  return { deleted: true, id: validRoomTypeId, response };
}

/**
 * Lists lightweight Channex room type options via `GET /api/v1/room_types/options`
 * (optionally filtered by `filter[property_id]`).
 */
export async function listChannexRoomTypeOptions(
  client: ChannexHttpClient,
  propertyId?: string,
): Promise<ChannexOptionsListResult> {
  let path = "/api/v1/room_types/options";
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
    "List Channex room type options",
  );
  const items = Array.isArray(response.data?.data) ? response.data.data : [];
  return { items, response };
}
