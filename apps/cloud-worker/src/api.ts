import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  type ChannexHttpClient,
  createChannexConfig,
  createChannexHttpClient,
} from "@proffkit/channex-client";
import {
  AppError,
  ForbiddenError,
  parseUntrustedJson,
  UnauthorizedError,
} from "@proffkit/core";
import { createDbPool, type Pool, withTransaction } from "@proffkit/db";
import Fastify, {
  type FastifyInstance,
  type preHandlerHookHandler,
} from "fastify";
import { Redis } from "ioredis";
import { z } from "zod";
import { type AriRouteOptions, registerAriRoutes } from "./api/ari.route.js";
import {
  type AuthRedisClient,
  type GoogleIdTokenVerifier,
  registerAuthRoutes,
} from "./api/auth.route.js";
import { registerErrorHandler } from "./api/error-handler.js";
import { registerEventsRoute } from "./api/events.route.js";
import {
  type HotelIdResolver,
  type IdempotencyRedisClient,
  registerIdempotencyHooks,
  requireIdempotencyKey,
} from "./api/middleware/idempotency.js";
import {
  type AuthStateStore,
  createRequireAuth,
  InMemoryAuthStateStore,
} from "./api/middleware/require-auth.js";
import {
  verifyCashfreeHmac,
  verifyChannexHmac,
  verifyRazorpayHmac,
} from "./api/middleware/verify-webhook.js";
import {
  registerProvisionRoutes,
  type TenantResolver,
} from "./api/provision.route.js";
import type { LicenseStatusChangeDeps } from "./billing/channex-cutoff.js";
import { type AppEnvConfig, loadEnv } from "./env.js";
import { createLoggerOptions } from "./logger.js";
import {
  ChannexProvisionService,
  InMemoryProvisionStateStore,
  type ProvisionStateStore,
} from "./services/channex-provision.service.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PROFFKIT_SUBDOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.proffkit\.com$/;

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

const GenericPaymentWebhookSchema = z.record(z.unknown());

const ScaffoldMutationSchema = z.object({
  reference: z.string().min(1, "reference is required"),
  amountMinorUnits: z.string().regex(/^\d+$/, "must be a non-negative integer"),
  note: z.string().max(500).optional(),
});

export interface ApiServerDeps {
  redis?: IdempotencyRedisClient;
  authRedis?: AuthRedisClient;
  dbPool?: Pool;
  logLevel?: string;
  logStream?: Writable;
  keepaliveIntervalMs?: number;
  jwtSecret?: string;
  authStore?: AuthStateStore;
  requireAuth?: preHandlerHookHandler;
  verifyGoogleIdToken?: GoogleIdTokenVerifier;
  accessTokenTtlSeconds?: number;
  nowSeconds?: () => number;
  channexWebhookSecret?: string | readonly string[];
  cashfreeWebhookSecret?: string | readonly string[];
  razorpayWebhookSecret?: string | readonly string[];
  allowedOrigins?: readonly string[];
  allowedCustomDomains?: readonly string[];
  isAllowedCustomDomain?: (originOrHost: string) => boolean | Promise<boolean>;
  resolveHotelId?: HotelIdResolver;
  resolveTenant?: TenantResolver;
  channexClient?: ChannexHttpClient;
  provisionStore?: ProvisionStateStore;
  provisionService?: ChannexProvisionService;
  deactivateChannel?: LicenseStatusChangeDeps["deactivateChannel"];
  deactivateChannels?: LicenseStatusChangeDeps["deactivateChannels"];
  onAvailabilityUpdate?: AriRouteOptions["onAvailabilityUpdate"];
  onRestrictionsUpdate?: AriRouteOptions["onRestrictionsUpdate"];
  onScaffoldCreate?: (input: {
    reference: string;
    amountMinorUnits: string;
    note?: string;
    requestId: string;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  registerExtraRoutes?: (app: FastifyInstance) => void;
}

class EphemeralInMemoryAuthRedis implements AuthRedisClient {
  private readonly store = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<"OK"> {
    this.store.set(key, value);
    return "OK";
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  async incr(key: string): Promise<number> {
    const current = Number(this.store.get(key) ?? "0");
    const next = Number.isFinite(current) ? current + 1 : 1;
    this.store.set(key, String(next));
    return next;
  }

  async expire(_key: string, _seconds: number): Promise<number> {
    return 1;
  }

  async getdel(key: string): Promise<string | null> {
    const value = this.store.get(key) ?? null;
    if (value !== null) {
      this.store.delete(key);
    }
    return value;
  }
}

export function parseAllowedOriginsCsv(raw?: string): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0 && entry !== "*");
}

/**
 * Strict CORS origin evaluator.
 * Allows:
 * - `https://proffkit.com` and `https://*.proffkit.com`
 * - Dev `http://localhost:*` and `http://127.0.0.1:*`
 * - Verified custom domains / explicitly allowed origins
 * NEVER allows wildcard `*` or spoofed suffixes like `https://proffkit.com.evil.com`.
 */
export async function isAllowedCorsOrigin(
  origin: string,
  options: {
    allowedOrigins?: readonly string[];
    allowedCustomDomains?: readonly string[];
    isAllowedCustomDomain?: (
      originOrHost: string,
    ) => boolean | Promise<boolean>;
  } = {},
): Promise<boolean> {
  const trimmed = origin.trim();
  if (trimmed.length === 0 || trimmed === "*" || trimmed === "null") {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  // Origin header must never include path/query/hash/userinfo
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }

  const normalizedOrigin = parsed.origin.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();

  // 1. Canonical Proffkit HTTPS origins
  if (parsed.protocol === "https:" && parsed.port === "") {
    if (hostname === "proffkit.com") {
      return true;
    }
    if (PROFFKIT_SUBDOMAIN_PATTERN.test(hostname)) {
      return true;
    }
  }

  // 2. Local development origins
  if (
    parsed.protocol === "http:" &&
    (hostname === "localhost" || hostname === "127.0.0.1")
  ) {
    return true;
  }

  // 3. Explicit allowed origins (exact match, never "*")
  if (options.allowedOrigins !== undefined) {
    for (const candidate of options.allowedOrigins) {
      const normalized = candidate.trim().toLowerCase();
      if (normalized !== "*" && normalized === normalizedOrigin) {
        return true;
      }
    }
  }

  // 4. Verified custom domains (HTTPS domain match or exact origin)
  if (options.allowedCustomDomains !== undefined) {
    for (const rawDomain of options.allowedCustomDomains) {
      const domain = rawDomain.trim().toLowerCase();
      if (domain.length === 0 || domain === "*") {
        continue;
      }
      if (domain === normalizedOrigin) {
        return true;
      }
      if (
        parsed.protocol === "https:" &&
        parsed.port === "" &&
        domain === hostname
      ) {
        return true;
      }
    }
  }

  // 5. Dynamic custom domain verifier callback
  if (options.isAllowedCustomDomain !== undefined) {
    if (await options.isAllowedCustomDomain(normalizedOrigin)) {
      return true;
    }
    if (
      parsed.protocol === "https:" &&
      parsed.port === "" &&
      (await options.isAllowedCustomDomain(hostname))
    ) {
      return true;
    }
  }

  return false;
}

function createUnconfiguredChannexClient(): ChannexHttpClient {
  const placeholderConfig = createChannexConfig({
    appEnv: "staging",
    baseUrl: "https://staging.channex.io",
    apiKey: "unconfigured",
    defaultGroupId: "00000000-0000-4000-8000-000000000000",
  });
  return createChannexHttpClient(placeholderConfig, async () => {
    throw new AppError(
      503,
      "CHANNEX_NOT_CONFIGURED",
      "Channex HTTP client is not configured for this server instance",
    );
  });
}

function isWebhookPath(url: string): boolean {
  const pathname = url.split("?")[0] ?? "";
  return pathname.startsWith("/webhooks/");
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

  // Capture exact raw bytes BEFORE JSON parsing strictly on `/webhooks/*`
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (request, body, done) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      if (isWebhookPath(request.url)) {
        request.rawBody = buf;
      }

      if (buf.length === 0) {
        done(null, undefined);
        return;
      }

      try {
        const parsed = JSON.parse(buf.toString("utf8")) as unknown;
        done(null, parsed);
      } catch (err) {
        done(err instanceof Error ? err : new SyntaxError("Invalid JSON"));
      }
    },
  );

  // Strict CORS allowlist hook (never `*`; rejects unknown Origin headers)
  const customDomainCheck =
    deps.isAllowedCustomDomain ??
    (deps.authStore?.isAllowedCustomDomain !== undefined
      ? (originOrHost: string) =>
          deps.authStore?.isAllowedCustomDomain?.(originOrHost) ?? false
      : undefined);

  app.addHook("onRequest", async (request, reply) => {
    const rawOrigin = request.headers.origin;
    if (typeof rawOrigin !== "string" || rawOrigin.length === 0) {
      return;
    }

    const allowed = await isAllowedCorsOrigin(rawOrigin, {
      allowedOrigins: deps.allowedOrigins,
      allowedCustomDomains: deps.allowedCustomDomains,
      isAllowedCustomDomain: customDomainCheck,
    });

    reply.header("vary", "Origin");

    if (!allowed) {
      if (request.method === "OPTIONS") {
        throw new ForbiddenError("CORS origin is not allowed");
      }
      return;
    }

    reply.header("access-control-allow-origin", rawOrigin);
    reply.header("access-control-allow-credentials", "true");
    reply.header(
      "access-control-allow-headers",
      "Authorization, Content-Type, Idempotency-Key, X-Request-Id",
    );
    reply.header(
      "access-control-allow-methods",
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );

    if (request.method === "OPTIONS") {
      return reply.status(204).send();
    }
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

  // Webhooks: verified strictly against captured rawBody bytes
  const channexWebhookPreHandlers: preHandlerHookHandler[] =
    deps.channexWebhookSecret !== undefined
      ? [
          verifyChannexHmac({
            secret: deps.channexWebhookSecret,
            nowSeconds: deps.nowSeconds,
          }),
        ]
      : [];

  app.post(
    "/webhooks/channex",
    { preHandler: channexWebhookPreHandlers },
    async (request, reply) => {
      const parsed = parseUntrustedJson(
        request.body as unknown,
        ChannexWebhookStubSchema,
      );
      request.log.info(
        { event: parsed.event, propertyId: parsed.property_id },
        "Received Channex webhook payload",
      );
      return reply.status(202).send({
        received: true,
        event: parsed.event,
      });
    },
  );

  const cashfreeWebhookPreHandler: preHandlerHookHandler =
    deps.cashfreeWebhookSecret !== undefined
      ? verifyCashfreeHmac({
          secret: deps.cashfreeWebhookSecret,
          nowSeconds: deps.nowSeconds,
        })
      : async () => {
          throw new UnauthorizedError(
            "Cashfree webhook secret is not configured",
          );
        };

  app.post(
    "/webhooks/cashfree",
    { preHandler: [cashfreeWebhookPreHandler] },
    async (request, reply) => {
      parseUntrustedJson(request.body as unknown, GenericPaymentWebhookSchema);
      return reply.status(202).send({
        received: true,
        provider: "cashfree",
      });
    },
  );

  const razorpayWebhookPreHandler: preHandlerHookHandler =
    deps.razorpayWebhookSecret !== undefined
      ? verifyRazorpayHmac({
          secret: deps.razorpayWebhookSecret,
        })
      : async () => {
          throw new UnauthorizedError(
            "Razorpay webhook secret is not configured",
          );
        };

  app.post(
    "/webhooks/razorpay",
    { preHandler: [razorpayWebhookPreHandler] },
    async (request, reply) => {
      parseUntrustedJson(request.body as unknown, GenericPaymentWebhookSchema);
      return reply.status(202).send({
        received: true,
        provider: "razorpay",
      });
    },
  );

  // Zero-SaaS Auth & RBAC Middleware Wiring
  const hasAuthConfig =
    deps.jwtSecret !== undefined || deps.requireAuth !== undefined;
  const authStore = hasAuthConfig
    ? (deps.authStore ?? new InMemoryAuthStateStore())
    : undefined;
  const authRedis = hasAuthConfig
    ? (deps.authRedis ?? new EphemeralInMemoryAuthRedis())
    : undefined;

  const activeRequireAuth: preHandlerHookHandler | undefined =
    deps.requireAuth ??
    (deps.jwtSecret !== undefined
      ? createRequireAuth({
          jwtSecret: deps.jwtSecret,
          redis: authRedis,
          authStore,
          nowSeconds: deps.nowSeconds,
        })
      : undefined);

  if (
    deps.jwtSecret !== undefined &&
    authStore !== undefined &&
    authRedis !== undefined &&
    activeRequireAuth !== undefined
  ) {
    registerAuthRoutes(app, {
      jwtSecret: deps.jwtSecret,
      authStore,
      redis: authRedis,
      requireAuth: activeRequireAuth,
      verifyGoogleIdToken: deps.verifyGoogleIdToken,
      accessTokenTtlSeconds: deps.accessTokenTtlSeconds,
      nowSeconds: deps.nowSeconds,
    });
  }

  if (activeRequireAuth !== undefined) {
    registerAriRoutes(app, {
      requireAuth: activeRequireAuth,
      onAvailabilityUpdate: deps.onAvailabilityUpdate,
      onRestrictionsUpdate: deps.onRestrictionsUpdate,
    });
  }

  if (deps.redis !== undefined) {
    const idempotencyGuard = requireIdempotencyKey({
      redis: deps.redis,
      resolveHotelId: deps.resolveHotelId,
      ...(deps.resolveHotelId === undefined && activeRequireAuth !== undefined
        ? { requireAuth: activeRequireAuth }
        : {}),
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

  const provisionService =
    deps.provisionService ??
    new ChannexProvisionService(
      deps.channexClient ?? createUnconfiguredChannexClient(),
      deps.provisionStore ?? new InMemoryProvisionStateStore(),
    );

  registerProvisionRoutes(app, {
    provisionService,
    ...(activeRequireAuth !== undefined && deps.resolveTenant === undefined
      ? { requireAuth: activeRequireAuth }
      : {}),
    ...(deps.resolveTenant !== undefined
      ? { resolveTenant: deps.resolveTenant }
      : {}),
    ...(deps.deactivateChannel !== undefined
      ? { deactivateChannel: deps.deactivateChannel }
      : {}),
    ...(deps.deactivateChannels !== undefined
      ? { deactivateChannels: deps.deactivateChannels }
      : {}),
  });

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
  const channexClient = createChannexHttpClient(env.channex);

  const app = buildApiServer({
    redis,
    authRedis: redis,
    dbPool,
    channexClient,
    jwtSecret: env.JWT_SECRET,
    channexWebhookSecret: env.CHANNEX_WEBHOOK_SECRET,
    cashfreeWebhookSecret: env.CASHFREE_WEBHOOK_SECRET,
    razorpayWebhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
    allowedOrigins: parseAllowedOriginsCsv(env.CORS_ALLOWED_ORIGINS),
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
