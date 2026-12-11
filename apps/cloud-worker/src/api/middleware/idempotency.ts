import {
  AppError,
  ConflictError,
  type TenantContext,
  UnauthorizedError,
  ValidationError,
} from "@proffkit/core";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";
import { z } from "zod";
import { IDEMPOTENCY_TTL_SECONDS, redisKeys } from "../../redis-keys.js";

const IN_PROGRESS_SENTINEL = "IN_PROGRESS" as const;

const CachedIdempotencyRecordSchema = z.object({
  statusCode: z.number().int().min(100).max(599),
  body: z.unknown(),
});

export interface IdempotencyRedisClient {
  set(
    key: string,
    value: string,
    expiryMode: "EX",
    ttlSeconds: number,
    nx: "NX",
  ): Promise<"OK" | null>;
  set(
    key: string,
    value: string,
    expiryMode: "EX",
    ttlSeconds: number,
  ): Promise<"OK" | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
}

export interface IdempotencyRequestState {
  readonly key: string;
  readonly ttlSeconds: number;
  readonly redis: IdempotencyRedisClient;
  settled: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    tenant?: TenantContext;
    idempotencyState?: IdempotencyRequestState;
  }
}

export type HotelIdResolver = (
  request: FastifyRequest,
) => string | undefined | Promise<string | undefined>;

export interface RequireIdempotencyKeyOptions {
  redis: IdempotencyRedisClient;
  resolveHotelId?: HotelIdResolver;
  requireAuth?: preHandlerHookHandler;
  ttlSeconds?: number;
}

function defaultResolveHotelId(request: FastifyRequest): string | undefined {
  return request.tenant?.hotelId;
}

function parsePayloadForCache(payload: unknown): unknown {
  if (typeof payload === "string") {
    if (payload.length === 0) {
      return null;
    }
    try {
      return JSON.parse(payload) as unknown;
    } catch {
      return payload;
    }
  }

  if (Buffer.isBuffer(payload)) {
    const asText = payload.toString("utf8");
    try {
      return JSON.parse(asText) as unknown;
    } catch {
      return asText;
    }
  }

  return payload;
}

function isServerError(error: unknown): boolean {
  if (error instanceof AppError) {
    return error.statusCode >= 500;
  }
  return true;
}

/**
 * Registers Fastify `onSend` and `onError` lifecycle hooks to persist cached
 * idempotent responses (< 500) or release the lock on 500 / thrown server errors.
 */
export function registerIdempotencyHooks(app: FastifyInstance): void {
  app.addHook("onError", async (request, _reply, error) => {
    const state = request.idempotencyState;
    if (state === undefined || state.settled) {
      return;
    }

    if (isServerError(error)) {
      state.settled = true;
      await state.redis.del(state.key);
    }
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const state = request.idempotencyState;
    if (state === undefined || state.settled) {
      return payload;
    }

    state.settled = true;

    if (reply.statusCode >= 500) {
      await state.redis.del(state.key);
      return payload;
    }

    const record = {
      statusCode: reply.statusCode,
      body: parsePayloadForCache(payload),
    };

    await state.redis.set(
      state.key,
      JSON.stringify(record),
      "EX",
      state.ttlSeconds,
    );

    return payload;
  });
}

/**
 * Route `preHandler` enforcing atomic Redis-backed Idempotency-Key semantics.
 *
 * - Missing `Idempotency-Key` header -> 422 ValidationError
 * - Atomic `SET idem:{hotel_id}:{idempotency_key} "IN_PROGRESS" EX 86400 NX`
 * - Existing `"IN_PROGRESS"` -> 409 ConflictError
 * - Existing cached response -> immediate replay without re-executing handler
 * - Handler success (< 500) -> cached with 86400s TTL via `registerIdempotencyHooks`
 * - Handler 500 / thrown server error -> `DEL` key so client can safely retry
 */
export function requireIdempotencyKey(
  options: RequireIdempotencyKeyOptions,
): preHandlerHookHandler {
  const resolveHotelId = options.resolveHotelId ?? defaultResolveHotelId;
  const ttlSeconds = options.ttlSeconds ?? IDEMPOTENCY_TTL_SECONDS;

  return async function idempotencyPreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<undefined | FastifyReply> {
    if (options.requireAuth !== undefined && request.tenant === undefined) {
      await options.requireAuth.call(
        request.server,
        request,
        reply,
        () => undefined,
      );
    }

    const rawHeader = request.headers["idempotency-key"];
    if (typeof rawHeader !== "string" || rawHeader.trim().length === 0) {
      throw new ValidationError("Missing Idempotency-Key header", {
        "idempotency-key": ["Idempotency-Key header is required"],
      });
    }

    const hotelId = await resolveHotelId(request);
    if (typeof hotelId !== "string" || hotelId.trim().length === 0) {
      throw new UnauthorizedError(
        "Authenticated tenant context is required for idempotent requests",
      );
    }

    const key = redisKeys.idempotency(hotelId, rawHeader.trim());
    const acquired = await options.redis.set(
      key,
      IN_PROGRESS_SENTINEL,
      "EX",
      ttlSeconds,
      "NX",
    );

    if (acquired === "OK") {
      request.idempotencyState = {
        key,
        ttlSeconds,
        redis: options.redis,
        settled: false,
      };
      return undefined;
    }

    const existing = await options.redis.get(key);
    if (existing === null || existing === IN_PROGRESS_SENTINEL) {
      throw new ConflictError(
        "A request with this Idempotency-Key is already in progress",
      );
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(existing) as unknown;
    } catch {
      throw new ConflictError("Idempotency state is currently unavailable");
    }

    const cached = CachedIdempotencyRecordSchema.safeParse(parsedRaw);
    if (!cached.success) {
      throw new ConflictError("Idempotency state is currently unavailable");
    }

    return reply.code(cached.data.statusCode).send(cached.data.body);
  };
}
