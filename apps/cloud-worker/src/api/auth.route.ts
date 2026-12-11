import { randomBytes, randomUUID } from "node:crypto";
import {
  ForbiddenError,
  parseUntrustedJson,
  RateLimitError,
  STAFF_ROLES,
  type StaffRole,
  UnauthorizedError,
  ValidationError,
} from "@proffkit/core";
import { hashPassword, verifyPassword } from "@proffkit/core/server";
import type {
  FastifyInstance,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";
import { z } from "zod";
import { redisKeys } from "../redis-keys.js";
import {
  type AuthStateStore,
  CLIENT_SURFACES,
  type ClientSurface,
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
  MOBILE_REFRESH_TOKEN_TTL_SECONDS,
  resolveAndVerifySessionVersion,
  type SessionVersionRedisClient,
  signAccessToken,
  signRefreshToken,
  verifyJwt,
} from "./middleware/require-auth.js";
import { requireRole } from "./middleware/require-role.js";

export const AUTH_LOCKOUT_MAX_FAILURES = 5;
export const AUTH_LOCKOUT_TTL_SECONDS = 900; // 15 minutes
export const AUTH_OTT_TTL_SECONDS = 300; // 5 minutes
export const MAX_ACTIVE_RECEPTIONISTS_PER_HOTEL = 2;

const ATOMIC_GETDEL_LUA = `
local val = redis.call("GET", KEYS[1])
if val then
  redis.call("DEL", KEYS[1])
end
return val
`;

export interface AuthRedisClient extends SessionVersionRedisClient {
  set(key: string, value: string): Promise<unknown>;
  set(
    key: string,
    value: string,
    expiryMode: "EX",
    ttlSeconds: number,
  ): Promise<unknown>;
  del(key: string): Promise<number>;
  incr?(key: string): Promise<number>;
  expire?(key: string, seconds: number): Promise<number>;
  getdel?(key: string): Promise<string | null>;
  eval?(
    script: string,
    numkeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

export interface VerifiedGoogleProfile {
  sub: string;
  email: string;
  emailVerified?: boolean;
  name?: string;
}

export type GoogleIdTokenVerifier = (
  idToken: string,
) => Promise<VerifiedGoogleProfile | null>;

export interface AuthRouteOptions {
  jwtSecret: string;
  authStore: AuthStateStore;
  redis: AuthRedisClient;
  requireAuth: preHandlerHookHandler;
  verifyGoogleIdToken?: GoogleIdTokenVerifier;
  accessTokenTtlSeconds?: number;
  nowSeconds?: () => number;
}

const LoginBodySchema = z.object({
  email: z.string().trim().email("Valid email is required"),
  password: z.string().min(1, "Password is required"),
  hotelId: z.string().trim().min(1).optional(),
  clientSurface: z.enum(CLIENT_SURFACES).optional(),
});

const GoogleOAuthBodySchema = z.object({
  idToken: z.string().trim().min(1, "Google idToken is required"),
  hotelId: z.string().trim().min(1).optional(),
  clientSurface: z.enum(CLIENT_SURFACES).optional(),
});

const RefreshBodySchema = z.object({
  refreshToken: z.string().trim().min(1, "refreshToken is required"),
});

const SwitchPropertyBodySchema = z.object({
  hotelId: z.string().trim().min(1, "hotelId is required"),
  clientSurface: z.enum(CLIENT_SURFACES).optional(),
});

const OttExchangeBodySchema = z.object({
  ott: z.string().trim().min(1, "ott is required"),
  clientSurface: z.enum(CLIENT_SURFACES).optional(),
});

const InviteStaffBodySchema = z.object({
  email: z.string().trim().email("Valid email is required"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  role: z.enum(STAFF_ROLES),
});

const OttStoredPayloadSchema = z.object({
  userId: z.string().min(1),
  hotelId: z.string().min(1),
  role: z.enum(STAFF_ROLES),
  sessionVersion: z.number().int().min(0),
});

interface RevokeParams {
  userId: string;
}

function assertDesktopOnlyForReceptionist(
  role: StaffRole,
  clientSurface: ClientSurface,
): void {
  if (role === "RECEPTIONIST" && clientSurface === "MOBILE") {
    throw new ForbiddenError(
      "Receptionist accounts are restricted to Desktop access only",
      {
        clientSurface: ["RECEPTIONIST role is blocked on MOBILE surface"],
      },
    );
  }
}

async function assertNotLockedOut(
  redis: AuthRedisClient,
  identifier: string,
): Promise<void> {
  const lockoutKey = redisKeys.authLockout(identifier);
  const raw = await redis.get(lockoutKey);
  if (raw !== null) {
    const attempts = Number(raw);
    if (Number.isFinite(attempts) && attempts >= AUTH_LOCKOUT_MAX_FAILURES) {
      throw new RateLimitError(
        "Account temporarily locked due to too many failed login attempts",
        {
          retryAfterSeconds: [String(AUTH_LOCKOUT_TTL_SECONDS)],
        },
      );
    }
  }
}

async function recordFailedLoginAttempt(
  redis: AuthRedisClient,
  identifier: string,
): Promise<number> {
  const lockoutKey = redisKeys.authLockout(identifier);
  if (typeof redis.incr === "function" && typeof redis.expire === "function") {
    const count = await redis.incr(lockoutKey);
    await redis.expire(lockoutKey, AUTH_LOCKOUT_TTL_SECONDS);
    return count;
  }

  const existing = await redis.get(lockoutKey);
  const current = existing !== null ? Number(existing) : 0;
  const next = Number.isFinite(current) ? current + 1 : 1;
  await redis.set(lockoutKey, String(next), "EX", AUTH_LOCKOUT_TTL_SECONDS);
  return next;
}

async function clearFailedLoginAttempts(
  redis: AuthRedisClient,
  identifier: string,
): Promise<void> {
  await redis.del(redisKeys.authLockout(identifier));
}

async function consumeOneTimeTokenAtomically(
  redis: AuthRedisClient,
  ottKey: string,
): Promise<string | null> {
  if (typeof redis.getdel === "function") {
    return redis.getdel(ottKey);
  }

  if (typeof redis.eval === "function") {
    const result = await redis.eval(ATOMIC_GETDEL_LUA, 1, ottKey);
    return typeof result === "string" ? result : null;
  }

  const value = await redis.get(ottKey);
  if (value !== null) {
    await redis.del(ottKey);
  }
  return value;
}

function requireTenant(request: FastifyRequest) {
  if (request.tenant === undefined) {
    throw new UnauthorizedError("Authenticated tenant context is required");
  }
  return request.tenant;
}

function issueTokenPair(
  input: {
    userId: string;
    email: string;
    hotelId: string;
    role: StaffRole;
    sessionVersion: number;
    clientSurface: ClientSurface;
  },
  options: Pick<
    AuthRouteOptions,
    "jwtSecret" | "accessTokenTtlSeconds" | "nowSeconds"
  >,
) {
  const accessTtl =
    options.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const refreshTtl =
    input.clientSurface === "MOBILE"
      ? MOBILE_REFRESH_TOKEN_TTL_SECONDS
      : DESKTOP_REFRESH_TOKEN_TTL_SECONDS;
  const nowSeconds = options.nowSeconds?.();

  const accessToken = signAccessToken(
    {
      userId: input.userId,
      hotelId: input.hotelId,
      role: input.role,
      sessionVersion: input.sessionVersion,
      clientSurface: input.clientSurface,
      ttlSeconds: accessTtl,
      nowSeconds,
    },
    options.jwtSecret,
  );

  const refreshToken = signRefreshToken(
    {
      userId: input.userId,
      hotelId: input.hotelId,
      role: input.role,
      sessionVersion: input.sessionVersion,
      clientSurface: input.clientSurface,
      ttlSeconds: refreshTtl,
      nowSeconds,
    },
    options.jwtSecret,
  );

  return {
    accessToken,
    refreshToken,
    tokenType: "Bearer" as const,
    expiresIn: accessTtl,
    refreshExpiresIn: refreshTtl,
    user: {
      id: input.userId,
      email: input.email,
      hotelId: input.hotelId,
      role: input.role,
      sessionVersion: input.sessionVersion,
      clientSurface: input.clientSurface,
    },
  };
}

/**
 * Registers zero-SaaS `/api/v1/auth/*` authentication, session revocation,
 * one-time token exchange, property switching, and staff invite endpoints.
 */
export function registerAuthRoutes(
  app: FastifyInstance,
  options: AuthRouteOptions,
): void {
  const { authStore, redis, requireAuth } = options;

  app.post("/api/v1/auth/login", async (request, reply) => {
    const input = parseUntrustedJson(request.body as unknown, LoginBodySchema);
    const identifier = input.email.trim().toLowerCase();

    await assertNotLockedOut(redis, identifier);

    const user = await authStore.findUserByEmail(identifier);
    if (user === null || !user.active) {
      await recordFailedLoginAttempt(redis, identifier);
      throw new UnauthorizedError("Invalid email or password");
    }

    const passwordValid = await verifyPassword(
      input.password,
      user.passwordHash,
    );
    if (!passwordValid) {
      await recordFailedLoginAttempt(redis, identifier);
      throw new UnauthorizedError("Invalid email or password");
    }

    await clearFailedLoginAttempts(redis, identifier);

    const memberships = (await authStore.listUserMemberships(user.id)).filter(
      (m) => m.active,
    );
    const selectedMembership =
      input.hotelId !== undefined
        ? memberships.find((m) => m.hotelId === input.hotelId)
        : memberships[0];

    if (selectedMembership === undefined) {
      throw new ForbiddenError("No active hotel membership found for user");
    }

    const clientSurface: ClientSurface = input.clientSurface ?? "DESKTOP";

    assertDesktopOnlyForReceptionist(selectedMembership.role, clientSurface);

    // Sync staff:sv:{user_id} in Redis with NO expiry
    await redis.set(
      redisKeys.staffSessionVersion(user.id),
      String(user.sessionVersion),
    );

    const tokens = issueTokenPair(
      {
        userId: user.id,
        email: user.email,
        hotelId: selectedMembership.hotelId,
        role: selectedMembership.role,
        sessionVersion: user.sessionVersion,
        clientSurface,
      },
      options,
    );

    return reply.status(200).send(tokens);
  });

  app.post("/api/v1/auth/oauth/google", async (request, reply) => {
    const input = parseUntrustedJson(
      request.body as unknown,
      GoogleOAuthBodySchema,
    );

    if (options.verifyGoogleIdToken === undefined) {
      throw new UnauthorizedError("Google OAuth verifier is not configured");
    }

    const profile = await options.verifyGoogleIdToken(input.idToken);
    if (profile === null || profile.emailVerified === false) {
      throw new UnauthorizedError("Invalid Google OAuth ID token");
    }

    const identifier = profile.email.trim().toLowerCase();
    await assertNotLockedOut(redis, identifier);

    const user =
      (await authStore.findUserByGoogleSub(profile.sub)) ??
      (await authStore.findUserByEmail(identifier));

    if (user === null || !user.active) {
      await recordFailedLoginAttempt(redis, identifier);
      throw new UnauthorizedError(
        "No active Proffkit account linked to Google profile",
      );
    }

    await clearFailedLoginAttempts(redis, identifier);

    const memberships = (await authStore.listUserMemberships(user.id)).filter(
      (m) => m.active,
    );
    const selectedMembership =
      input.hotelId !== undefined
        ? memberships.find((m) => m.hotelId === input.hotelId)
        : memberships[0];

    if (selectedMembership === undefined) {
      throw new ForbiddenError("No active hotel membership found for user");
    }

    const clientSurface: ClientSurface = input.clientSurface ?? "DESKTOP";

    assertDesktopOnlyForReceptionist(selectedMembership.role, clientSurface);

    await redis.set(
      redisKeys.staffSessionVersion(user.id),
      String(user.sessionVersion),
    );

    const tokens = issueTokenPair(
      {
        userId: user.id,
        email: user.email,
        hotelId: selectedMembership.hotelId,
        role: selectedMembership.role,
        sessionVersion: user.sessionVersion,
        clientSurface,
      },
      options,
    );

    return reply.status(200).send(tokens);
  });

  app.post("/api/v1/auth/refresh", async (request, reply) => {
    const input = parseUntrustedJson(
      request.body as unknown,
      RefreshBodySchema,
    );

    const claims = verifyJwt(input.refreshToken, options.jwtSecret, {
      expectedTokenType: "refresh",
      nowSeconds: options.nowSeconds?.(),
    });

    await resolveAndVerifySessionVersion(claims.sub, claims.sessionVersion, {
      redis,
      authStore,
    });

    const user = await authStore.findUserById(claims.sub);
    if (user === null || !user.active) {
      throw new UnauthorizedError("User account is inactive");
    }

    const membership = await authStore.getMembership(
      claims.hotelId,
      claims.sub,
    );
    if (membership === null || !membership.active) {
      throw new ForbiddenError("Hotel membership is no longer active");
    }

    assertDesktopOnlyForReceptionist(membership.role, claims.clientSurface);

    const accessTtl =
      options.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    const accessToken = signAccessToken(
      {
        userId: user.id,
        hotelId: membership.hotelId,
        role: membership.role,
        sessionVersion: user.sessionVersion,
        clientSurface: claims.clientSurface,
        ttlSeconds: accessTtl,
        nowSeconds: options.nowSeconds?.(),
      },
      options.jwtSecret,
    );

    return reply.status(200).send({
      accessToken,
      tokenType: "Bearer",
      expiresIn: accessTtl,
      user: {
        id: user.id,
        email: user.email,
        hotelId: membership.hotelId,
        role: membership.role,
        sessionVersion: user.sessionVersion,
        clientSurface: claims.clientSurface,
      },
    });
  });

  app.post(
    "/api/v1/auth/switch-property",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenant = requireTenant(request);
      const input = parseUntrustedJson(
        request.body as unknown,
        SwitchPropertyBodySchema,
      );

      const membership = await authStore.getMembership(
        input.hotelId,
        tenant.userId,
      );
      if (membership === null || !membership.active) {
        throw new ForbiddenError(
          "User does not have an active membership for target property",
        );
      }

      const clientSurface: ClientSurface = input.clientSurface ?? "DESKTOP";
      assertDesktopOnlyForReceptionist(membership.role, clientSurface);

      const user = await authStore.findUserById(tenant.userId);
      if (user === null || !user.active) {
        throw new UnauthorizedError("User account is inactive");
      }

      const tokens = issueTokenPair(
        {
          userId: user.id,
          email: user.email,
          hotelId: membership.hotelId,
          role: membership.role,
          sessionVersion: user.sessionVersion,
          clientSurface,
        },
        options,
      );

      return reply.status(200).send(tokens);
    },
  );

  app.post(
    "/api/v1/auth/ott",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenant = requireTenant(request);
      const ott = randomBytes(32).toString("hex");
      const ottKey = redisKeys.authOneTimeToken(ott);

      await redis.set(
        ottKey,
        JSON.stringify({
          userId: tenant.userId,
          hotelId: tenant.hotelId,
          role: tenant.role,
          sessionVersion: tenant.sessionVersion,
        }),
        "EX",
        AUTH_OTT_TTL_SECONDS,
      );

      return reply.status(201).send({
        ott,
        expiresIn: AUTH_OTT_TTL_SECONDS,
      });
    },
  );

  app.post("/api/v1/auth/ott/exchange", async (request, reply) => {
    const input = parseUntrustedJson(
      request.body as unknown,
      OttExchangeBodySchema,
    );
    const ottKey = redisKeys.authOneTimeToken(input.ott);
    const rawPayload = await consumeOneTimeTokenAtomically(redis, ottKey);

    if (rawPayload === null) {
      throw new UnauthorizedError(
        "One-time token is invalid, expired, or already used",
      );
    }

    let parsedOtt: z.infer<typeof OttStoredPayloadSchema>;
    try {
      parsedOtt = parseUntrustedJson(rawPayload, OttStoredPayloadSchema);
    } catch {
      throw new UnauthorizedError("Malformed one-time token payload");
    }

    await resolveAndVerifySessionVersion(
      parsedOtt.userId,
      parsedOtt.sessionVersion,
      { redis, authStore },
    );

    const user = await authStore.findUserById(parsedOtt.userId);
    if (user === null || !user.active) {
      throw new UnauthorizedError("User account is inactive");
    }

    const membership = await authStore.getMembership(
      parsedOtt.hotelId,
      parsedOtt.userId,
    );
    if (membership === null || !membership.active) {
      throw new ForbiddenError("Hotel membership is inactive");
    }

    const clientSurface: ClientSurface = input.clientSurface ?? "DESKTOP";
    assertDesktopOnlyForReceptionist(membership.role, clientSurface);

    const tokens = issueTokenPair(
      {
        userId: user.id,
        email: user.email,
        hotelId: membership.hotelId,
        role: membership.role,
        sessionVersion: user.sessionVersion,
        clientSurface,
      },
      options,
    );

    return reply.status(200).send(tokens);
  });

  app.post(
    "/api/v1/auth/staff/invite",
    { preHandler: [requireAuth, requireRole(["OWNER", "MANAGER"])] },
    async (request, reply) => {
      const tenant = requireTenant(request);
      // Strictly strip/ignore any req.body.hotel_id; always scope to request.tenant.hotelId
      const input = parseUntrustedJson(
        request.body as unknown,
        InviteStaffBodySchema,
      );

      const normalizedEmail = input.email.trim().toLowerCase();
      let user = await authStore.findUserByEmail(normalizedEmail);

      if (input.role === "RECEPTIONIST") {
        const existingMembership =
          user !== null
            ? await authStore.getMembership(tenant.hotelId, user.id)
            : null;
        const alreadyActiveReceptionist =
          existingMembership?.active === true &&
          existingMembership.role === "RECEPTIONIST";

        if (!alreadyActiveReceptionist) {
          const activeReceptionists = await authStore.countActiveReceptionists(
            tenant.hotelId,
          );
          if (activeReceptionists >= MAX_ACTIVE_RECEPTIONISTS_PER_HOTEL) {
            throw new ValidationError(
              "Maximum 2 active receptionists allowed per hotel",
              {
                role: [
                  `Hotel already has ${MAX_ACTIVE_RECEPTIONISTS_PER_HOTEL} active RECEPTIONIST seats`,
                ],
              },
            );
          }
        }
      }

      if (user === null) {
        const passwordHash = await hashPassword(input.password);
        user = await authStore.createUser({
          id: randomUUID(),
          email: normalizedEmail,
          passwordHash,
          sessionVersion: 1,
          active: true,
        });
      }

      await authStore.upsertMembership({
        hotelId: tenant.hotelId,
        userId: user.id,
        role: input.role,
        active: true,
      });

      await redis.set(
        redisKeys.staffSessionVersion(user.id),
        String(user.sessionVersion),
      );

      return reply.status(201).send({
        userId: user.id,
        email: user.email,
        hotelId: tenant.hotelId,
        role: input.role,
        sessionVersion: user.sessionVersion,
      });
    },
  );

  app.post<{ Params: RevokeParams }>(
    "/api/v1/auth/staff/:userId/revoke",
    { preHandler: [requireAuth, requireRole(["OWNER", "MANAGER"])] },
    async (request, reply) => {
      const tenant = requireTenant(request);
      const targetUserId = request.params.userId.trim();
      if (targetUserId.length === 0) {
        throw new ValidationError("userId parameter is required");
      }

      const membership = await authStore.getMembership(
        tenant.hotelId,
        targetUserId,
      );
      if (membership === null) {
        throw new ForbiddenError(
          "Cannot revoke staff member outside authenticated hotel",
        );
      }

      const newVersion = await authStore.incrementSessionVersion(targetUserId);
      if (newVersion === null) {
        throw new ValidationError("Target staff user not found");
      }

      // Immediately sync updated session version into Redis with NO expiry
      await redis.set(
        redisKeys.staffSessionVersion(targetUserId),
        String(newVersion),
      );

      return reply.status(200).send({
        revoked: true,
        userId: targetUserId,
        hotelId: tenant.hotelId,
        sessionVersion: newVersion,
      });
    },
  );
}
