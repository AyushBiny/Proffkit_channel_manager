import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseUntrustedJson } from "@proffkit/core";
import { createDbPool, type Pool, withTransaction } from "@proffkit/db";
import Fastify, { type FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { z } from "zod";
import { registerErrorHandler } from "./api/error-handler.js";
import { registerEventsRoute } from "./api/events.route.js";
import {
  type HotelIdResolver,
  type IdempotencyRedisClient,
  registerIdempotencyHooks,
  requireIdempotencyKey,
} from "./api/middleware/idempotency.js";
import { type AppEnvConfig, loadEnv } from "./env.js";
import { createLoggerOptions } from "./logger.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CaddyAllowDomainQuerySchema = z.object({
  domain: z
    .string()
    .trim()
    .min(1, "domain query parameter is required")
    .max(253)
    .regex(
      /^[a-z0-9.-]+$/i,
      "domain must contain only valid hostname characters",
    ),
});

const ChannexWebhookStubSchema = z.object({
  event: z.string().min(1, "event is required"),
  property_id: z.string().min(1).optional(),
  payload: z.record(z.unknown()).optional(),
});

const ScaffoldMutationSchema = z.object({
  reference: z.string().min(1, "reference is required"),
  amountMinorUnits: z.string().regex(/^\d+$/, "must be a non-negative integer"),
  note: z.string().max(500).optional(),
});

export interface ApiServerDeps {
  redis?: IdempotencyRedisClient;
  dbPool?: Pool;
  logLevel?: string;
  logStream?: Writable;
  keepaliveIntervalMs?: number;
  resolveHotelId?: HotelIdResolver;
  onScaffoldCreate?: (input: {
    reference: string;
    amountMinorUnits: string;
    note?: string;
    requestId: string;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  registerExtraRoutes?: (app: FastifyInstance) => void;
}

/**
 * Builds the configured Fastify API server without listening on a socket.
 * Exported directly for deterministic integration and breakage tests.
 */
export function buildApiServer(deps: ApiServerDeps = {}): FastifyInstance {
  const app = Fastify({
    requestIdHeader: false,
    genReqId(req) {
      const incoming = req.headers["x-request-id"];
      if (typeof incoming === "string" && UUID_PATTERN.test(incoming)) {
        return incoming;
      }
      return randomUUID();
    },
    logger: createLoggerOptions({
      name: "proffkit-api",
      level: deps.logLevel ?? "info",
      stream: deps.logStream,
    }),
  });

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("x-request-id", request.id);
    return payload;
  });

  registerErrorHandler(app);
  registerIdempotencyHooks(app);

  app.get("/health", async () => {
    return { status: "ok" };
  });

  app.get("/internal/caddy/allow-domain", async (request) => {
    const query = parseUntrustedJson(
      request.query as unknown,
      CaddyAllowDomainQuerySchema,
    );
    return {
      allowed: true,
      domain: query.domain.toLowerCase(),
    };
  });

  registerEventsRoute(app, {
    keepaliveIntervalMs: deps.keepaliveIntervalMs,
  });

  app.post("/webhooks/channex", async (request, reply) => {
    const parsed = parseUntrustedJson(
      request.body as unknown,
      ChannexWebhookStubSchema,
    );
    request.log.info(
      { event: parsed.event, propertyId: parsed.property_id },
      "Received Channex webhook stub payload",
    );
    return reply.status(202).send({
      received: true,
      event: parsed.event,
    });
  });

  if (deps.redis !== undefined) {
    const idempotencyGuard = requireIdempotencyKey({
      redis: deps.redis,
      resolveHotelId: deps.resolveHotelId,
    });

    app.post(
      "/api/v1/scaffold/idempotent-command",
      {
        preHandler: [idempotencyGuard],
      },
      async (request, reply) => {
        const input = parseUntrustedJson(
          request.body as unknown,
          ScaffoldMutationSchema,
        );

        if (deps.onScaffoldCreate !== undefined) {
          const created = await deps.onScaffoldCreate({
            ...input,
            requestId: request.id,
          });
          return reply.status(201).send(created);
        }

        if (deps.dbPool !== undefined) {
          const dbResult = await withTransaction(
            deps.dbPool,
            async (_tx, client) => {
              const res = await client.query<{ ok: number }>("SELECT 1 AS ok");
              return res.rows[0]?.ok ?? 1;
            },
          );
          return reply.status(201).send({
            id: randomUUID(),
            reference: input.reference,
            amountMinorUnits: input.amountMinorUnits,
            dbCheck: dbResult,
          });
        }

        return reply.status(201).send({
          id: randomUUID(),
          reference: input.reference,
          amountMinorUnits: input.amountMinorUnits,
        });
      },
    );
  }

  if (deps.registerExtraRoutes !== undefined) {
    deps.registerExtraRoutes(app);
  }

  return app;
}

export async function startApiServer(
  envInput?: AppEnvConfig,
): Promise<{ app: FastifyInstance; close: () => Promise<void> }> {
  const env = envInput ?? loadEnv();
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  const dbPool = createDbPool(env.DATABASE_URL);

  const app = buildApiServer({
    redis,
    dbPool,
    logLevel: env.LOG_LEVEL,
  });

  await app.listen({
    host: env.API_HOST,
    port: env.API_PORT,
  });

  const close = async (): Promise<void> => {
    await app.close();
    await dbPool.end();
    redis.disconnect();
  };

  return { app, close };
}

function isDirectEntrypoint(): boolean {
  const entryArg = process.argv[1];
  if (entryArg === undefined) {
    return false;
  }
  return (
    path.resolve(entryArg) === path.resolve(fileURLToPath(import.meta.url))
  );
}

if (isDirectEntrypoint()) {
  startApiServer()
    .then(({ app, close }) => {
      const shutdown = (signal: string): void => {
        app.log.info({ signal }, "Shutting down API server");
        void close().finally(() => {
          process.exit(0);
        });
      };

      process.on("SIGINT", () => shutdown("SIGINT"));
      process.on("SIGTERM", () => shutdown("SIGTERM"));
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `Failed to start API server: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
