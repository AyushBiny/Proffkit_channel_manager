import { createHmac, timingSafeEqual } from "node:crypto";
import {
  STAFF_ROLES,
  type StaffRole,
  type TenantContext,
  UnauthorizedError,
} from "@proffkit/core";
import type { FastifyRequest, preHandlerHookHandler } from "fastify";
import { redisKeys } from "../../redis-keys.js";

export const CLIENT_SURFACES = ["DESKTOP", "MOBILE", "WEB"] as const;
export type ClientSurface = (typeof CLIENT_SURFACES)[number];

export type JwtTokenType = "access" | "refresh";

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
export const MAX_ACCESS_TOKEN_TTL_SECONDS = 30 * 60; // 30 minutes
export const DESKTOP_REFRESH_TOKEN_TTL_SECONDS = 24 * 60 * 60; // 1 day
export const MOBILE_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

export interface ProffkitJwtClaims {
  sub: string;
  hotelId: string;
  role: StaffRole;
  sessionVersion: number;
  clientSurface: ClientSurface;
  tokenType: JwtTokenType;
  iat: number;
  exp: number;
}

export interface SignTokenInput {
  userId: string;
  hotelId: string;
  role: StaffRole;
  sessionVersion: number;
  clientSurface: ClientSurface;
  ttlSeconds?: number;
  nowSeconds?: number;
}

export interface VerifyJwtOptions {
  expectedTokenType?: JwtTokenType;
  nowSeconds?: number;
}

export interface SessionVersionRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

export interface AuthUserRecord {
  id: string;
  email: string;
  passwordHash: string;
  googleSub?: string | null;
  sessionVersion: number;
  active: boolean;
}

export interface HotelMembershipRecord {
  hotelId: string;
  userId: string;
  role: StaffRole;
  active: boolean;
}

/**
 * Phase 1 stepping-stone auth persistence contract (swappable for Drizzle/PostgreSQL in Phase 2).
 */
export interface AuthStateStore {
  findUserById(userId: string): Promise<AuthUserRecord | null>;
  findUserByEmail(email: string): Promise<AuthUserRecord | null>;
  findUserByGoogleSub(googleSub: string): Promise<AuthUserRecord | null>;
  createUser(user: AuthUserRecord): Promise<AuthUserRecord>;
  incrementSessionVersion(userId: string): Promise<number | null>;
  getSessionVersion(userId: string): Promise<number | null>;
  getMembership(
    hotelId: string,
    userId: string,
  ): Promise<HotelMembershipRecord | null>;
  listUserMemberships(userId: string): Promise<HotelMembershipRecord[]>;
  upsertMembership(
    membership: HotelMembershipRecord,
  ): Promise<HotelMembershipRecord>;
  countActiveReceptionists(hotelId: string): Promise<number>;
  isAllowedCustomDomain?(originOrHost: string): Promise<boolean> | boolean;
}

export class InMemoryAuthStateStore implements AuthStateStore {
  private readonly usersById = new Map<string, AuthUserRecord>();
  private readonly userIdByEmail = new Map<string, string>();
  private readonly userIdByGoogleSub = new Map<string, string>();
  private readonly memberships = new Map<string, HotelMembershipRecord>();
  private readonly verifiedCustomDomains = new Set<string>();

  private membershipKey(hotelId: string, userId: string): string {
    return `${hotelId}::${userId}`;
  }

  async findUserById(userId: string): Promise<AuthUserRecord | null> {
    const user = this.usersById.get(userId);
    return user !== undefined ? { ...user } : null;
  }

  async findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    const userId = this.userIdByEmail.get(email.trim().toLowerCase());
    if (userId === undefined) {
      return null;
    }
    return this.findUserById(userId);
  }

  async findUserByGoogleSub(googleSub: string): Promise<AuthUserRecord | null> {
    const userId = this.userIdByGoogleSub.get(googleSub);
    if (userId === undefined) {
      return null;
    }
    return this.findUserById(userId);
  }

  async createUser(user: AuthUserRecord): Promise<AuthUserRecord> {
    const normalized: AuthUserRecord = {
      ...user,
      email: user.email.trim().toLowerCase(),
    };
    this.usersById.set(normalized.id, normalized);
    this.userIdByEmail.set(normalized.email, normalized.id);
    if (
      typeof normalized.googleSub === "string" &&
      normalized.googleSub.length > 0
    ) {
      this.userIdByGoogleSub.set(normalized.googleSub, normalized.id);
    }
    return { ...normalized };
  }

  async incrementSessionVersion(userId: string): Promise<number | null> {
    const user = this.usersById.get(userId);
    if (user === undefined) {
      return null;
    }
    user.sessionVersion += 1;
    return user.sessionVersion;
  }

  async getSessionVersion(userId: string): Promise<number | null> {
    const user = this.usersById.get(userId);
    if (user === undefined || !user.active) {
      return null;
    }
    return user.sessionVersion;
  }

  async getMembership(
    hotelId: string,
    userId: string,
  ): Promise<HotelMembershipRecord | null> {
    const record = this.memberships.get(this.membershipKey(hotelId, userId));
    return record !== undefined ? { ...record } : null;
  }

  async listUserMemberships(userId: string): Promise<HotelMembershipRecord[]> {
    const result: HotelMembershipRecord[] = [];
    for (const record of this.memberships.values()) {
      if (record.userId === userId) {
        result.push({ ...record });
      }
    }
    return result;
  }

  async upsertMembership(
    membership: HotelMembershipRecord,
  ): Promise<HotelMembershipRecord> {
    const copy: HotelMembershipRecord = { ...membership };
    this.memberships.set(this.membershipKey(copy.hotelId, copy.userId), copy);
    return { ...copy };
  }

  async countActiveReceptionists(hotelId: string): Promise<number> {
    let count = 0;
    for (const record of this.memberships.values()) {
      if (
        record.hotelId === hotelId &&
        record.role === "RECEPTIONIST" &&
        record.active
      ) {
        count += 1;
      }
    }
    return count;
  }

  addVerifiedCustomDomain(domain: string): void {
    const normalized = domain.trim().toLowerCase();
    if (normalized.length > 0) {
      this.verifiedCustomDomains.add(normalized);
    }
  }

  listVerifiedCustomDomains(): string[] {
    return [...this.verifiedCustomDomains];
  }

  isAllowedCustomDomain(originOrHost: string): boolean {
    const normalized = originOrHost.trim().toLowerCase();
    if (this.verifiedCustomDomains.has(normalized)) {
      return true;
    }
    try {
      const parsed = new URL(normalized);
      return (
        parsed.protocol === "https:" &&
        this.verifiedCustomDomains.has(parsed.hostname.toLowerCase())
      );
    } catch {
      return false;
    }
  }
}

function base64UrlEncodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function base64UrlDecodeJson(segment: string): unknown {
  const raw = Buffer.from(segment, "base64url").toString("utf8");
  return JSON.parse(raw) as unknown;
}

function signHs256(signingInput: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(signingInput, "utf8").digest();
}

export function signJwt(
  claims: Omit<ProffkitJwtClaims, "iat" | "exp"> & {
    iat?: number;
    exp?: number;
  },
  secret: string,
  ttlSeconds = DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
): string {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new UnauthorizedError("JWT signing secret is not configured");
  }
  const iat = claims.iat ?? Math.floor(Date.now() / 1000);
  const exp = claims.exp ?? iat + ttlSeconds;

  const fullClaims: ProffkitJwtClaims = {
    sub: claims.sub,
    hotelId: claims.hotelId,
    role: claims.role,
    sessionVersion: claims.sessionVersion,
    clientSurface: claims.clientSurface,
    tokenType: claims.tokenType,
    iat,
    exp,
  };

  const headerB64 = base64UrlEncodeJson({ alg: "HS256", typ: "JWT" });
  const payloadB64 = base64UrlEncodeJson(fullClaims);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = signHs256(signingInput, secret).toString("base64url");

  return `${signingInput}.${sigB64}`;
}

export function signAccessToken(input: SignTokenInput, secret: string): string {
  const ttl = input.ttlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const iat = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub: input.userId,
      hotelId: input.hotelId,
      role: input.role,
      sessionVersion: input.sessionVersion,
      clientSurface: input.clientSurface,
      tokenType: "access",
      iat,
      exp: iat + ttl,
    },
    secret,
    ttl,
  );
}

export function signRefreshToken(
  input: SignTokenInput,
  secret: string,
): string {
  const defaultTtl =
    input.clientSurface === "MOBILE"
      ? MOBILE_REFRESH_TOKEN_TTL_SECONDS
      : DESKTOP_REFRESH_TOKEN_TTL_SECONDS;
  const ttl = input.ttlSeconds ?? defaultTtl;
  const iat = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub: input.userId,
      hotelId: input.hotelId,
      role: input.role,
      sessionVersion: input.sessionVersion,
      clientSurface: input.clientSurface,
      tokenType: "refresh",
      iat,
      exp: iat + ttl,
    },
    secret,
    ttl,
  );
}

function isValidClaimsObject(raw: unknown): raw is ProffkitJwtClaims {
  if (typeof raw !== "object" || raw === null) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.sub === "string" &&
    obj.sub.trim().length > 0 &&
    typeof obj.hotelId === "string" &&
    obj.hotelId.trim().length > 0 &&
    typeof obj.role === "string" &&
    STAFF_ROLES.includes(obj.role as StaffRole) &&
    typeof obj.sessionVersion === "number" &&
    Number.isSafeInteger(obj.sessionVersion) &&
    obj.sessionVersion >= 0 &&
    typeof obj.clientSurface === "string" &&
    CLIENT_SURFACES.includes(obj.clientSurface as ClientSurface) &&
    (obj.tokenType === "access" || obj.tokenType === "refresh") &&
    typeof obj.iat === "number" &&
    Number.isFinite(obj.iat) &&
    typeof obj.exp === "number" &&
    Number.isFinite(obj.exp)
  );
}

export function verifyJwt(
  token: string,
  secret: string,
  options: VerifyJwtOptions = {},
): ProffkitJwtClaims {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new UnauthorizedError("Missing JWT token");
  }

  const segments = token.split(".");
  if (segments.length !== 3) {
    throw new UnauthorizedError("Malformed JWT token");
  }

  const [headerB64, payloadB64, sigB64] = segments;
  if (
    headerB64 === undefined ||
    payloadB64 === undefined ||
    sigB64 === undefined ||
    headerB64.length === 0 ||
    payloadB64.length === 0 ||
    sigB64.length === 0
  ) {
    throw new UnauthorizedError("Malformed JWT token");
  }

  let headerRaw: unknown;
  try {
    headerRaw = base64UrlDecodeJson(headerB64);
  } catch {
    throw new UnauthorizedError("Invalid JWT header");
  }

  if (
    typeof headerRaw !== "object" ||
    headerRaw === null ||
    (headerRaw as Record<string, unknown>).alg !== "HS256"
  ) {
    throw new UnauthorizedError("Unsupported JWT algorithm");
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = signHs256(signingInput, secret);
  const providedSig = Buffer.from(sigB64, "base64url");

  if (
    providedSig.length !== expectedSig.length ||
    !timingSafeEqual(providedSig, expectedSig)
  ) {
    throw new UnauthorizedError("Invalid JWT signature");
  }

  let payloadRaw: unknown;
  try {
    payloadRaw = base64UrlDecodeJson(payloadB64);
  } catch {
    throw new UnauthorizedError("Invalid JWT payload");
  }

  if (!isValidClaimsObject(payloadRaw)) {
    throw new UnauthorizedError("Invalid JWT claims");
  }

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (nowSeconds >= payloadRaw.exp) {
    throw new UnauthorizedError("JWT token has expired");
  }

  if (
    options.expectedTokenType !== undefined &&
    payloadRaw.tokenType !== options.expectedTokenType
  ) {
    throw new UnauthorizedError("Unexpected JWT token type");
  }

  return payloadRaw;
}

export interface RequireAuthOptions {
  jwtSecret: string;
  redis?: SessionVersionRedisClient;
  authStore?: Pick<AuthStateStore, "getSessionVersion">;
  nowSeconds?: () => number;
}

export async function resolveAndVerifySessionVersion(
  userId: string,
  tokenSessionVersion: number,
  deps: Pick<RequireAuthOptions, "redis" | "authStore">,
): Promise<number> {
  const svKey = redisKeys.staffSessionVersion(userId);
  let currentVersion: number | null = null;

  if (deps.redis !== undefined) {
    const cached = await deps.redis.get(svKey);
    if (cached !== null) {
      const parsed = Number(cached);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        currentVersion = parsed;
      }
    }
  }

  if (currentVersion === null) {
    if (deps.authStore === undefined) {
      throw new UnauthorizedError("Session state unavailable");
    }
    const rehydrated = await deps.authStore.getSessionVersion(userId);
    if (rehydrated === null) {
      throw new UnauthorizedError("Session invalid or user inactive");
    }
    currentVersion = rehydrated;
    if (deps.redis !== undefined) {
      await deps.redis.set(svKey, String(rehydrated));
    }
  }

  if (tokenSessionVersion !== currentVersion) {
    throw new UnauthorizedError("Session Revoked");
  }

  return currentVersion;
}

/**
 * Verifies `Authorization: Bearer <jwt>`, checks Redis `staff:sv:{user_id}`
 * (with fail-closed rehydration from `AuthStateStore`), and attaches the canonical
 * 4-field `request.tenant` strictly from the verified JWT claims.
 */
export function createRequireAuth(
  options: RequireAuthOptions,
): preHandlerHookHandler {
  return async function requireAuthPreHandler(
    request: FastifyRequest,
  ): Promise<void> {
    const authHeader = request.headers.authorization;
    if (typeof authHeader !== "string") {
      throw new UnauthorizedError("Missing Authorization header");
    }

    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    const token = match?.[1];
    if (token === undefined) {
      throw new UnauthorizedError("Invalid Authorization header format");
    }

    const claims = verifyJwt(token, options.jwtSecret, {
      expectedTokenType: "access",
      nowSeconds: options.nowSeconds?.(),
    });

    await resolveAndVerifySessionVersion(claims.sub, claims.sessionVersion, {
      redis: options.redis,
      authStore: options.authStore,
    });

    // Strictly derive tenant context from verified JWT claims — NEVER from req.body or req.params.
    const tenant: TenantContext = {
      hotelId: claims.hotelId,
      userId: claims.sub,
      role: claims.role,
      sessionVersion: claims.sessionVersion,
    };

    request.tenant = tenant;
  };
}

export const requireAuth = createRequireAuth;
