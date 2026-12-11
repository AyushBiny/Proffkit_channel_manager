import { ValidationError } from "@proffkit/core";
import { z } from "zod";
import {
  assertChannexDeleteOk,
  assertChannexResponseOk,
  extractChannexResourceId,
  parseChannexInput,
} from "../errors.js";
import {
  type ChannexHttpClient,
  type ChannexHttpResponse,
  type FetchAllChannexPagesOptions,
  type FetchAllChannexPagesResult,
  fetchAllChannexPages,
} from "../http.js";
import {
  type ChannexChannelRule,
  type ChannexChannelRuleInput,
  ChannexChannelRuleSchema,
  MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL,
} from "./schemas.js";

const NonEmptyRuleIdSchema = z
  .string()
  .trim()
  .min(1, "Identifier must be a non-empty string");

export interface ExistingAvailabilityRuleRef {
  readonly id?: string;
  readonly affected_channels?: readonly string[];
  readonly attributes?: {
    readonly affected_channels?: readonly string[];
  };
}

export interface UpsertChannexAvailabilityRuleOptions {
  readonly existingRuleId?: string | null;
  readonly existingRuleCountForChannel?:
    | number
    | Readonly<Record<string, number>>;
  readonly existingRules?: readonly ExistingAvailabilityRuleRef[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ChannexAvailabilityRuleMutationResult<T = unknown> {
  readonly id: string;
  readonly payload: ChannexChannelRule;
  readonly response: ChannexHttpResponse<T>;
}

export interface DeleteChannexAvailabilityRuleOptions {
  readonly channexPropertyId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface DeleteChannexAvailabilityRuleResult<T = unknown> {
  readonly deleted: true;
  readonly id: string;
  readonly response: ChannexHttpResponse<T>;
}

function assertChannelRuleCapNotExceeded(
  affectedChannels: readonly string[],
  options: UpsertChannexAvailabilityRuleOptions | undefined,
): void {
  if (options === undefined) {
    return;
  }

  const isUpdate =
    options.existingRuleId !== undefined && options.existingRuleId !== null;
  const countSpec = options.existingRuleCountForChannel;

  if (!isUpdate && typeof countSpec === "number") {
    if (countSpec >= MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL) {
      throw new ValidationError(
        `Channex allows at most ${MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL} availability rules per channel`,
        {
          affected_channels: [
            `Channel already has ${countSpec} availability rules (maximum is ${MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL})`,
          ],
        },
      );
    }
  } else if (
    !isUpdate &&
    countSpec !== undefined &&
    typeof countSpec === "object"
  ) {
    for (const channelId of affectedChannels) {
      const currentCount = countSpec[channelId] ?? 0;
      if (currentCount >= MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL) {
        throw new ValidationError(
          `Channex allows at most ${MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL} availability rules per channel`,
          {
            affected_channels: [
              `Channel "${channelId}" already has ${currentCount} availability rules (maximum is ${MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL})`,
            ],
          },
        );
      }
    }
  }

  if (options.existingRules !== undefined) {
    const countsByChannel = new Map<string, number>();
    for (const rule of options.existingRules) {
      if (isUpdate && rule.id === options.existingRuleId) {
        continue;
      }
      const channels =
        rule.affected_channels ?? rule.attributes?.affected_channels ?? [];
      for (const ch of channels) {
        countsByChannel.set(ch, (countsByChannel.get(ch) ?? 0) + 1);
      }
    }

    for (const channelId of affectedChannels) {
      const currentCount = countsByChannel.get(channelId) ?? 0;
      if (currentCount >= MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL) {
        throw new ValidationError(
          `Channex allows at most ${MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL} availability rules per channel`,
          {
            affected_channels: [
              `Channel "${channelId}" already has ${currentCount} availability rules (maximum is ${MAX_CHANNEL_AVAILABILITY_RULES_PER_CHANNEL})`,
            ],
          },
        );
      }
    }
  }
}

/**
 * Lists Channex Channel Availability Rules via `GET /api/v1/channel_availability_rules`
 * with 1-indexed pagination and 50-page hard brake.
 */
export async function listChannexAvailabilityRules<TItem = unknown>(
  client: ChannexHttpClient,
  propertyId: string,
  channelId?: string,
  options?: FetchAllChannexPagesOptions,
): Promise<FetchAllChannexPagesResult<TItem>> {
  const validPropertyId = parseChannexInput(
    NonEmptyRuleIdSchema,
    propertyId,
    "Invalid Channex property_id",
  );

  let path = `/api/v1/channel_availability_rules?filter[property_id]=${encodeURIComponent(validPropertyId)}`;
  if (channelId !== undefined) {
    const validChannelId = parseChannexInput(
      NonEmptyRuleIdSchema,
      channelId,
      "Invalid Channex channel_id",
    );
    path += `&filter[channel_id]=${encodeURIComponent(validChannelId)}`;
  }

  return fetchAllChannexPages<TItem>(client, path, {
    ...options,
    channexPropertyId: validPropertyId,
  });
}

/**
 * Validates and creates (`POST /api/v1/channel_availability_rules`) or updates
 * (`PUT /api/v1/channel_availability_rules/:id`) a Channex Channel Availability Rule.
 *
 * - Rejects `days: []`, `end_date <= start_date`, empty `affected_channels`/`affected_room_types`,
 *   invalid `type`/`value` combinations, and >50 rules per channel locally with `ValidationError` (422)
 *   and 0 fetches.
 */
export async function upsertChannexAvailabilityRule<T = unknown>(
  client: ChannexHttpClient,
  input: ChannexChannelRuleInput,
  options?: UpsertChannexAvailabilityRuleOptions,
): Promise<ChannexAvailabilityRuleMutationResult<T>> {
  const validated = parseChannexInput(
    ChannexChannelRuleSchema,
    input,
    "Invalid Channex channel availability rule payload",
  );

  assertChannelRuleCapNotExceeded(validated.affected_channels, options);

  const requestOpts = {
    ...(validated.property_id !== undefined
      ? { channexPropertyId: validated.property_id }
      : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  };

  if (
    options?.existingRuleId !== undefined &&
    options.existingRuleId !== null
  ) {
    const validRuleId = parseChannexInput(
      NonEmptyRuleIdSchema,
      options.existingRuleId,
      "Invalid Channex channel availability rule id",
    );

    const response = assertChannexResponseOk(
      await client.put<T>(
        `/api/v1/channel_availability_rules/${encodeURIComponent(validRuleId)}`,
        { channel_availability_rule: validated },
        requestOpts,
      ),
      "Update Channex channel availability rule",
    );

    return {
      id: validRuleId,
      payload: validated,
      response,
    };
  }

  const response = assertChannexResponseOk(
    await client.post<T>(
      "/api/v1/channel_availability_rules",
      { channel_availability_rule: validated },
      requestOpts,
    ),
    "Create Channex channel availability rule",
  );

  const id = extractChannexResourceId(
    response.data,
    "channel_availability_rule",
  );

  return {
    id,
    payload: validated,
    response,
  };
}

/**
 * Deletes a Channex Channel Availability Rule via `DELETE /api/v1/channel_availability_rules/:id`.
 */
export async function deleteChannexAvailabilityRule<T = unknown>(
  client: ChannexHttpClient,
  ruleId: string,
  options?: DeleteChannexAvailabilityRuleOptions,
): Promise<DeleteChannexAvailabilityRuleResult<T>> {
  const validRuleId = parseChannexInput(
    NonEmptyRuleIdSchema,
    ruleId,
    "Invalid Channex channel availability rule id",
  );

  const response = assertChannexDeleteOk(
    await client.delete<T>(
      `/api/v1/channel_availability_rules/${encodeURIComponent(validRuleId)}`,
      {
        ...(options?.channexPropertyId !== undefined
          ? { channexPropertyId: options.channexPropertyId }
          : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      },
    ),
    "channel_availability_rule",
  );

  return {
    deleted: true,
    id: validRuleId,
    response,
  };
}
