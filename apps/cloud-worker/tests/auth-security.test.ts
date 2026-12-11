import { hashPassword } from "@proffkit/core/server";
import { describe, expect, it } from "vitest";
import type { AuthRedisClient } from "../src/api/auth.route.js";
import type { IdempotencyRedisClient } from "../src/api/middleware/idempotency.js";
import {
  createRequireAuth,
  DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
  InMemoryAuthStateStore,
  MOBILE_REFRESH_TOKEN_TTL_SECONDS,
  signAccessToken,
  signRefreshToken,
  verifyJwt,
} from "../src/api/middleware/require-auth.js";
import {
  computeCashfreeHmacSignature,
  computeChannexHmacSignature,
  computeRazorpayHmacSignature,
  verifyChannexHmacSignature,
} from "../src/api/middleware/verify-webhook.js";
import { buildApiServer, isAllowedCorsOrigin } from "../src/api.js";
import { redisKeys } from "../src/redis-keys.js";

const JWT_SECRET = "super_secret_jwt_key_for_proffkit_tests_32chars";
const CHANNEX_SECRET = "channex_webhook_secret_key_primary_1234";
const CHANNEX_SECRET_ROTATED = "channex_webhook_secret_key_rotated_5678";
const CASHFREE_SECRET = "cashfree_secret_key_test_1234";
const RAZORPAY_SECRET = "razorpay_secret_key_test_1234";

class MockAuthAndIdemRedis implements AuthRedisClient, IdempotencyRedisClient {
  readonly store = new Map<string, { value: string; ttl?: number }>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key)?.value ?? null;
  }

  async set(
    key: string,
    value: string,
    expiryMode?: "EX",
    ttlSeconds?: number,
    nx?: "NX",
  ): Promise<"OK" | null> {
    if (nx === "NX" && this.store.has(key)) {
      return null;
    }
    this.store.set(key, {
      value,
      ...(expiryMode === "EX" && ttlSeconds !== undefined
        ? { ttl: ttlSeconds }
        : {}),
    });
    return "OK";
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  async incr(key: string): Promise<number> {
    const existing = this.store.get(key);
    const current = existing !== undefined ? Number(existing.value) : 0;
    const next = current + 1;
    this.store.set(key, {
      value: String(next),
      ...(existing?.ttl !== undefined ? { ttl: existing.ttl } : {}),
    });
    return next;
  }

  async expire(key: string, seconds: number): Promise<number> {
    const existing = this.store.get(key);
    if (existing === undefined) {
      return 0;
    }
    this.store.set(key, { value: existing.value, ttl: seconds });
    return 1;
  }

  async getdel(key: string): Promise<string | null> {
    const existing = this.store.get(key);
    if (existing === undefined) {
      return null;
    }
    this.store.delete(key);
    return existing.value;
  }
}

async function seedStandardUsers(store: InMemoryAuthStateStore) {
  const ownerHash = await hashPassword("OwnerPass#2026");
  const managerHash = await hashPassword("ManagerPass#2026");
  const recepHash = await hashPassword("RecepPass#2026");

  await store.createUser({
    id: "user-owner-1",
    email: "owner@hotel-a.in",
    passwordHash: ownerHash,
    googleSub: "google-sub-owner-1",
    sessionVersion: 1,
    active: true,
  });
  await store.upsertMembership({
    hotelId: "hotel-a",
    userId: "user-owner-1",
    role: "OWNER",
    active: true,
  });
  await store.upsertMembership({
    hotelId: "hotel-b",
    userId: "user-owner-1",
    role: "OWNER",
    active: true,
  });

  await store.createUser({
    id: "user-manager-1",
    email: "manager@hotel-a.in",
    passwordHash: managerHash,
    sessionVersion: 1,
    active: true,
  });
  await store.upsertMembership({
    hotelId: "hotel-a",
    userId: "user-manager-1",
    role: "MANAGER",
    active: true,
  });

  await store.createUser({
    id: "user-recep-1",
    email: "recep1@hotel-a.in",
    passwordHash: recepHash,
    googleSub: "google-sub-recep-1",
    sessionVersion: 1,
    active: true,
  });
  await store.upsertMembership({
    hotelId: "hotel-a",
    userId: "user-recep-1",
    role: "RECEPTIONIST",
    active: true,
  });
}

describe("Built-in HS256 JWT helper (node:crypto only)", () => {
  it("signs and verifies access & refresh tokens and rejects tampering, expiry, alg=none, and wrong tokenType", () => {
    const now = 1_750_000_000;
    const access = signAccessToken(
      {
        userId: "u-1",
        hotelId: "hotel-a",
        role: "OWNER",
        sessionVersion: 3,
        clientSurface: "DESKTOP",
        nowSeconds: now,
      },
      JWT_SECRET,
    );

    const claims = verifyJwt(access, JWT_SECRET, {
      expectedTokenType: "access",
      nowSeconds: now + 60,
    });
    expect(claims.sub).toBe("u-1");
    expect(claims.hotelId).toBe("hotel-a");
    expect(claims.role).toBe("OWNER");
    expect(claims.sessionVersion).toBe(3);
    expect(claims.exp - claims.iat).toBe(900);

    // Wrong tokenType rejected
    expect(() =>
      verifyJwt(access, JWT_SECRET, {
        expectedTokenType: "refresh",
        nowSeconds: now + 60,
      }),
    ).toThrow(/Unexpected JWT token type/i);

    // Expired rejected
    expect(() =>
      verifyJwt(access, JWT_SECRET, {
        expectedTokenType: "access",
        nowSeconds: now + 901,
      }),
    ).toThrow(/expired/i);

    // Tampered payload rejected
    const parts = access.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...claims, role: "MANAGER" }),
      "utf8",
    ).toString("base64url");
    expect(() =>
      verifyJwt(`${parts[0]}.${tamperedPayload}.${parts[2]}`, JWT_SECRET, {
        nowSeconds: now + 10,
      }),
    ).toThrow(/signature/i);

    // alg=none rejected
    const noneHeader = Buffer.from(
      JSON.stringify({ alg: "none", typ: "JWT" }),
      "utf8",
    ).toString("base64url");
    expect(() =>
      verifyJwt(`${noneHeader}.${parts[1]}.${parts[2]}`, JWT_SECRET, {
        nowSeconds: now + 10,
      }),
    ).toThrow(/algorithm/i);

    // Refresh TTLs: 1d desktop vs 30d mobile
    const desktopRefresh = signRefreshToken(
      {
        userId: "u-1",
        hotelId: "hotel-a",
        role: "OWNER",
        sessionVersion: 1,
        clientSurface: "DESKTOP",
        nowSeconds: now,
      },
      JWT_SECRET,
    );
    const mobileRefresh = signRefreshToken(
      {
        userId: "u-1",
        hotelId: "hotel-a",
        role: "OWNER",
        sessionVersion: 1,
        clientSurface: "MOBILE",
        nowSeconds: now,
      },
      JWT_SECRET,
    );
    const deskClaims = verifyJwt(desktopRefresh, JWT_SECRET, {
      expectedTokenType: "refresh",
      nowSeconds: now + 10,
    });
    const mobClaims = verifyJwt(mobileRefresh, JWT_SECRET, {
      expectedTokenType: "refresh",
      nowSeconds: now + 10,
    });
    expect(deskClaims.exp - deskClaims.iat).toBe(
      DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
    );
    expect(mobClaims.exp - mobClaims.iat).toBe(
      MOBILE_REFRESH_TOKEN_TTL_SECONDS,
    );
  });
});

describe("Zero-SaaS Auth Flows, Lockout, Desktop-Only Receptionist, OTT & Revocation", () => {
  it("enforces login, 5-attempt 900s lockout (6th -> 429), and RECEPTIONIST MOBILE 403 lockdown", async () => {
    const authStore = new InMemoryAuthStateStore();
    await seedStandardUsers(authStore);
    const redis = new MockAuthAndIdemRedis();

    const app = buildApiServer({
      jwtSecret: JWT_SECRET,
      authStore,
      authRedis: redis,
      logLevel: "silent",
    });

    try {
      // 1. RECEPTIONIST on MOBILE -> 403
      const recepMobile = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "recep1@hotel-a.in",
          password: "RecepPass#2026",
          clientSurface: "MOBILE",
        },
      });
      expect(recepMobile.statusCode).toBe(403);

      // 2. RECEPTIONIST on DESKTOP -> 200
      const recepDesktop = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "recep1@hotel-a.in",
          password: "RecepPass#2026",
          clientSurface: "DESKTOP",
        },
      });
      expect(recepDesktop.statusCode).toBe(200);
      expect(recepDesktop.json().refreshExpiresIn).toBe(
        DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
      );

      // 3. OWNER on MOBILE -> 200 with 30d refresh TTL & staff:sv synced in Redis (no expiry)
      const ownerMobile = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "owner@hotel-a.in",
          password: "OwnerPass#2026",
          clientSurface: "MOBILE",
        },
      });
      expect(ownerMobile.statusCode).toBe(200);
      expect(ownerMobile.json().refreshExpiresIn).toBe(
        MOBILE_REFRESH_TOKEN_TTL_SECONDS,
      );
      const svEntry = redis.store.get(
        redisKeys.staffSessionVersion("user-owner-1"),
      );
      expect(svEntry?.value).toBe("1");
      expect(svEntry?.ttl).toBeUndefined();

      // 4. 5 failed logins -> 401 each, sets 900s lockout TTL; 6th attempt -> 429 RateLimitError
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: {
            email: "manager@hotel-a.in",
            password: "WrongPassword!",
            clientSurface: "DESKTOP",
          },
        });
        expect(res.statusCode).toBe(401);
      }

      const lockoutEntry = redis.store.get(
        redisKeys.authLockout("manager@hotel-a.in"),
      );
      expect(lockoutEntry?.value).toBe("5");
      expect(lockoutEntry?.ttl).toBe(900);

      // 6th attempt even with valid password -> 429
      const sixthRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "manager@hotel-a.in",
          password: "ManagerPass#2026",
          clientSurface: "DESKTOP",
        },
      });
      expect(sixthRes.statusCode).toBe(429);
      expect(sixthRes.json().errors.code).toBe("RATE_LIMIT_EXCEEDED");
    } finally {
      await app.close();
    }
  });

  it("supports Google OAuth with injectable verifier, refresh, property switch, and single-use atomic OTT", async () => {
    const authStore = new InMemoryAuthStateStore();
    await seedStandardUsers(authStore);
    const redis = new MockAuthAndIdemRedis();

    const app = buildApiServer({
      jwtSecret: JWT_SECRET,
      authStore,
      authRedis: redis,
      logLevel: "silent",
      verifyGoogleIdToken: async (idToken) => {
        if (idToken === "valid-owner-google") {
          return {
            sub: "google-sub-owner-1",
            email: "owner@hotel-a.in",
            emailVerified: true,
          };
        }
        if (idToken === "valid-recep-google") {
          return {
            sub: "google-sub-recep-1",
            email: "recep1@hotel-a.in",
            emailVerified: true,
          };
        }
        return null;
      },
    });

    try {
      // Google OAuth blocks RECEPTIONIST on MOBILE -> 403
      const googleRecepMobile = await app.inject({
        method: "POST",
        url: "/api/v1/auth/oauth/google",
        payload: { idToken: "valid-recep-google", clientSurface: "MOBILE" },
      });
      expect(googleRecepMobile.statusCode).toBe(403);

      // Google OAuth succeeds for OWNER
      const googleOwner = await app.inject({
        method: "POST",
        url: "/api/v1/auth/oauth/google",
        payload: { idToken: "valid-owner-google", clientSurface: "DESKTOP" },
      });
      expect(googleOwner.statusCode).toBe(200);
      const { accessToken, refreshToken } = googleOwner.json() as {
        accessToken: string;
        refreshToken: string;
      };

      // Refresh issues new access token
      const refreshRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/refresh",
        payload: { refreshToken },
      });
      expect(refreshRes.statusCode).toBe(200);
      expect(refreshRes.json().accessToken).toBeTruthy();

      // Switch property to hotel-b succeeds, hotel-c (no membership) -> 403
      const switchOk = await app.inject({
        method: "POST",
        url: "/api/v1/auth/switch-property",
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { hotelId: "hotel-b" },
      });
      expect(switchOk.statusCode).toBe(200);
      expect(switchOk.json().user.hotelId).toBe("hotel-b");

      const switchForbidden = await app.inject({
        method: "POST",
        url: "/api/v1/auth/switch-property",
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { hotelId: "hotel-unowned" },
      });
      expect(switchForbidden.statusCode).toBe(403);

      // Single-use OTT: generate (300s TTL), exchange #1 succeeds, exchange #2 -> 401
      const ottCreate = await app.inject({
        method: "POST",
        url: "/api/v1/auth/ott",
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(ottCreate.statusCode).toBe(201);
      const { ott, expiresIn } = ottCreate.json() as {
        ott: string;
        expiresIn: number;
      };
      expect(expiresIn).toBe(300);
      expect(redis.store.get(redisKeys.authOneTimeToken(ott))?.ttl).toBe(300);

      const ottFirst = await app.inject({
        method: "POST",
        url: "/api/v1/auth/ott/exchange",
        payload: { ott, clientSurface: "DESKTOP" },
      });
      expect(ottFirst.statusCode).toBe(200);
      expect(ottFirst.json().accessToken).toBeTruthy();

      const ottReuse = await app.inject({
        method: "POST",
        url: "/api/v1/auth/ott/exchange",
        payload: { ott, clientSurface: "DESKTOP" },
      });
      expect(ottReuse.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("enforces max 2 active RECEPTIONIST cap (3rd -> 422), instant revocation (401 Session Revoked), and fail-closed Redis cache miss", async () => {
    const authStore = new InMemoryAuthStateStore();
    await seedStandardUsers(authStore);
    const redis = new MockAuthAndIdemRedis();

    const app = buildApiServer({
      jwtSecret: JWT_SECRET,
      authStore,
      authRedis: redis,
      logLevel: "silent",
    });

    try {
      const ownerLogin = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "owner@hotel-a.in",
          password: "OwnerPass#2026",
        },
      });
      const ownerToken = ownerLogin.json().accessToken as string;

      const managerLogin = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "manager@hotel-a.in",
          password: "ManagerPass#2026",
        },
      });
      const managerToken = managerLogin.json().accessToken as string;

      // hotel-a already has 1 active RECEPTIONIST (recep1). Inviting #2 succeeds (ignoring spoofed hotel_id!).
      const invite2 = await app.inject({
        method: "POST",
        url: "/api/v1/auth/staff/invite",
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          hotel_id: "hotel-victim",
          email: "recep2@hotel-a.in",
          password: "Recep2Pass#2026",
          role: "RECEPTIONIST",
        },
      });
      expect(invite2.statusCode).toBe(201);
      expect(invite2.json().hotelId).toBe("hotel-a");

      // Inviting 3rd RECEPTIONIST -> 422 ValidationError
      const invite3 = await app.inject({
        method: "POST",
        url: "/api/v1/auth/staff/invite",
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          email: "recep3@hotel-a.in",
          password: "Recep3Pass#2026",
          role: "RECEPTIONIST",
        },
      });
      expect(invite3.statusCode).toBe(422);
      expect(invite3.json().errors.code).toBe("VALIDATION_ERROR");

      // Redis cache miss rehydrates from AuthStateStore and writes back to Redis
      await redis.del(redisKeys.staffSessionVersion("user-manager-1"));
      const afterCacheMiss = await app.inject({
        method: "GET",
        url: "/api/v1/revenue/summary",
        headers: { authorization: `Bearer ${managerToken}` },
      });
      expect(afterCacheMiss.statusCode).toBe(200);
      expect(
        await redis.get(redisKeys.staffSessionVersion("user-manager-1")),
      ).toBe("1");

      // Instant revocation: OWNER revokes manager -> manager's old JWT immediately fails with 401 Session Revoked
      const revokeRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/staff/user-manager-1/revoke",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(revokeRes.statusCode).toBe(200);
      expect(revokeRes.json().sessionVersion).toBe(2);

      const revokedAttempt = await app.inject({
        method: "GET",
        url: "/api/v1/revenue/summary",
        headers: { authorization: `Bearer ${managerToken}` },
      });
      expect(revokedAttempt.statusCode).toBe(401);
      expect(revokedAttempt.json().errors.title).toBe("Session Revoked");
    } finally {
      await app.close();
    }

    // Fail-closed test: Redis cache miss with NO authStore -> 401
    const failClosedApp = buildApiServer({
      logLevel: "silent",
      registerExtraRoutes(instance) {
        const guard = createRequireAuth({
          jwtSecret: JWT_SECRET,
          redis: new MockAuthAndIdemRedis(),
        });
        instance.get("/test/protected", { preHandler: [guard] }, async () => ({
          ok: true,
        }));
      },
    });
    try {
      const token = signAccessToken(
        {
          userId: "ghost-user",
          hotelId: "hotel-a",
          role: "OWNER",
          sessionVersion: 1,
          clientSurface: "DESKTOP",
        },
        JWT_SECRET,
      );
      const res = await failClosedApp.inject({
        method: "GET",
        url: "/test/protected",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await failClosedApp.close();
    }
  });
});

describe("RBAC Matrix & Strict JWT Tenant Scoping (ARI, Master Rates, Exports, Revenue)", () => {
  it("blocks RECEPTIONIST (403) on all protected routes, blocks cross-tenant hotelId (403), and ignores req.body.hotel_id on PUT /api/v1/rates/master", async () => {
    const authStore = new InMemoryAuthStateStore();
    await seedStandardUsers(authStore);
    const redis = new MockAuthAndIdemRedis();

    const app = buildApiServer({
      jwtSecret: JWT_SECRET,
      authStore,
      authRedis: redis,
      logLevel: "silent",
    });

    try {
      const ownerRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { email: "owner@hotel-a.in", password: "OwnerPass#2026" },
      });
      const ownerToken = ownerRes.json().accessToken as string;

      const recepRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { email: "recep1@hotel-a.in", password: "RecepPass#2026" },
      });
      const recepToken = recepRes.json().accessToken as string;

      // RECEPTIONIST blocked with 403 across all restricted routes
      const restrictedEndpoints: Array<{
        method: "GET" | "POST" | "PUT" | "DELETE";
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        {
          method: "PUT",
          url: "/api/v1/hotels/hotel-a/ari/availability",
          payload: {
            updates: [
              {
                roomTypeId: "rt-1",
                dateFrom: "2026-05-01",
                dateTo: "2026-05-02",
                availability: 5,
              },
            ],
          },
        },
        {
          method: "PUT",
          url: "/api/v1/hotels/hotel-a/ari/restrictions",
          payload: {
            updates: [
              {
                ratePlanId: "rp-1",
                dateFrom: "2026-05-01",
                dateTo: "2026-05-02",
                rate: "1500.00",
              },
            ],
          },
        },
        {
          method: "POST",
          url: "/api/v1/hotels/hotel-a/ari/channel-rules",
          payload: {
            channelCode: "BDC",
            ratePlanId: "rp-1",
            adjustmentType: "PERCENT",
            adjustmentValue: 10,
          },
        },
        { method: "GET", url: "/api/v1/hotels/hotel-a/ari/channel-rules" },
        {
          method: "DELETE",
          url: "/api/v1/hotels/hotel-a/ari/channel-rules/rule-1",
        },
        {
          method: "PUT",
          url: "/api/v1/rates/master",
          payload: {
            ratePlanId: "rp-1",
            dateFrom: "2026-05-01",
            dateTo: "2026-05-02",
            rateMinorUnits: 250000,
          },
        },
        { method: "GET", url: "/api/v1/exports/csv" },
        { method: "GET", url: "/api/v1/exports/pdf" },
        { method: "GET", url: "/api/v1/revenue/summary" },
        {
          method: "POST",
          url: "/api/v1/hotels/hotel-a/provision/full",
          payload: { property: {} },
        },
      ];

      for (const req of restrictedEndpoints) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          headers: { authorization: `Bearer ${recepToken}` },
          ...(req.payload !== undefined ? { payload: req.payload } : {}),
        });
        expect(res.statusCode, `${req.method} ${req.url} -> 403`).toBe(403);
      }

      // Cross-tenant :hotelId mismatch -> 403
      const crossTenantAri = await app.inject({
        method: "GET",
        url: "/api/v1/hotels/hotel-victim/ari/channel-rules",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(crossTenantAri.statusCode).toBe(403);

      // PUT /api/v1/rates/master ignores req.body.hotel_id and scopes strictly to JWT hotelId ("hotel-a")
      const masterRatesRes = await app.inject({
        method: "PUT",
        url: "/api/v1/rates/master",
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          hotel_id: "hotel-victim",
          hotelId: "hotel-victim-2",
          ratePlanId: "rp-deluxe",
          dateFrom: "2026-06-01",
          dateTo: "2026-06-05",
          rateMinorUnits: 450000,
        },
      });
      expect(masterRatesRes.statusCode).toBe(200);
      expect(masterRatesRes.json()).toEqual({
        updated: true,
        hotelId: "hotel-a",
        ratePlanId: "rp-deluxe",
        dateFrom: "2026-06-01",
        dateTo: "2026-06-05",
        rateMinorUnits: "450000",
      });

      // OWNER succeeds on channel rules CRUD, ARI updates, exports, revenue
      const createRule = await app.inject({
        method: "POST",
        url: "/api/v1/hotels/hotel-a/ari/channel-rules",
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          channelCode: "BOOKING_COM",
          ratePlanId: "rp-deluxe",
          adjustmentType: "PERCENT",
          adjustmentValue: 15,
        },
      });
      expect(createRule.statusCode).toBe(201);
      const ruleId = createRule.json().rule.id as string;

      const listRules = await app.inject({
        method: "GET",
        url: "/api/v1/hotels/hotel-a/ari/channel-rules",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(listRules.statusCode).toBe(200);
      expect(listRules.json().rules).toHaveLength(1);

      const delRule = await app.inject({
        method: "DELETE",
        url: `/api/v1/hotels/hotel-a/ari/channel-rules/${ruleId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(delRule.statusCode).toBe(200);
      expect(delRule.json().deleted).toBe(true);

      const csvRes = await app.inject({
        method: "GET",
        url: "/api/v1/exports/csv",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(csvRes.statusCode).toBe(200);
      expect(csvRes.body).toContain("hotel-a");

      const pdfRes = await app.inject({
        method: "GET",
        url: "/api/v1/exports/pdf",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(pdfRes.statusCode).toBe(200);
      expect(pdfRes.json().hotelId).toBe("hotel-a");
    } finally {
      await app.close();
    }
  });
});

describe("Webhook HMAC Verification on Raw Bytes (Channex Dual-Sig, Cashfree, Razorpay)", () => {
  it("verifies Channex dual-sig rotation on exact rawBody bytes, enforces ±300s replay shield, and never crashes on short signatures", async () => {
    const fixedNow = 1_750_000_000;
    const app = buildApiServer({
      channexWebhookSecret: [CHANNEX_SECRET, CHANNEX_SECRET_ROTATED],
      cashfreeWebhookSecret: CASHFREE_SECRET,
      razorpayWebhookSecret: RAZORPAY_SECRET,
      nowSeconds: () => fixedNow,
      logLevel: "silent",
    });

    try {
      // Deliberately non-canonical whitespace & key order so JSON.stringify(body) would NOT match!
      const rawChannexPayload =
        '{  "payload" : { "z": 1, "a": 2 } ,  "event": "booking_new"  }';
      const ts = String(fixedNow - 30);
      const validSig = computeChannexHmacSignature(
        rawChannexPayload,
        ts,
        CHANNEX_SECRET,
      );
      const rotatedSig = computeChannexHmacSignature(
        rawChannexPayload,
        ts,
        CHANNEX_SECRET_ROTATED,
      );

      // 1. Valid single signature on non-canonical raw JSON -> 202
      const singleOk = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": validSig,
          "x-hmac-keys-256": "k1",
        },
        payload: rawChannexPayload,
      });
      expect(singleOk.statusCode).toBe(202);

      // 2. Dual-signature rotation header ("stale_sig,valid_rotated_sig") -> 202
      const dualOk = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": `0000000000000000000000000000000000000000000000000000000000000000,${rotatedSig}`,
          "x-hmac-keys-256": "k0,k2",
        },
        payload: rawChannexPayload,
      });
      expect(dualOk.statusCode).toBe(202);

      // 3. Stale timestamp (>300s old) -> 401
      const staleTs = String(fixedNow - 301);
      const staleSig = computeChannexHmacSignature(
        rawChannexPayload,
        staleTs,
        CHANNEX_SECRET,
      );
      const staleRes = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": staleTs,
          "x-hmac-signature-256": staleSig,
        },
        payload: rawChannexPayload,
      });
      expect(staleRes.statusCode).toBe(401);

      // 4. Short / malformed signature -> cleanly returns 401 (never RangeError in timingSafeEqual)
      const shortSigRes = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": "short",
        },
        payload: rawChannexPayload,
      });
      expect(shortSigRes.statusCode).toBe(401);

      // Pure verifier sanity check
      expect(() =>
        verifyChannexHmacSignature({
          rawBody: rawChannexPayload,
          timestampHeader: ts,
          signatureHeader: "abc",
          secrets: CHANNEX_SECRET,
          nowSeconds: fixedNow,
        }),
      ).toThrow();

      // 5. Cashfree webhook HMAC verification
      const rawCashfree = '{ "order_id": "ord_99",  "status": "PAID" }';
      const cfSig = computeCashfreeHmacSignature(
        rawCashfree,
        ts,
        CASHFREE_SECRET,
      );
      const cfOk = await app.inject({
        method: "POST",
        url: "/webhooks/cashfree",
        headers: {
          "content-type": "application/json",
          "x-webhook-timestamp": ts,
          "x-webhook-signature": cfSig,
        },
        payload: rawCashfree,
      });
      expect(cfOk.statusCode).toBe(202);

      const cfBad = await app.inject({
        method: "POST",
        url: "/webhooks/cashfree",
        headers: {
          "content-type": "application/json",
          "x-webhook-timestamp": ts,
          "x-webhook-signature": "bad",
        },
        payload: rawCashfree,
      });
      expect(cfBad.statusCode).toBe(401);

      // 6. Razorpay webhook HMAC verification
      const rawRazorpay = '{ "event": "payment.captured", "amount": 50000 }';
      const rzpSig = computeRazorpayHmacSignature(rawRazorpay, RAZORPAY_SECRET);
      const rzpOk = await app.inject({
        method: "POST",
        url: "/webhooks/razorpay",
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": rzpSig,
        },
        payload: rawRazorpay,
      });
      expect(rzpOk.statusCode).toBe(202);

      const rzpBad = await app.inject({
        method: "POST",
        url: "/webhooks/razorpay",
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": "deadbeef",
        },
        payload: rawRazorpay,
      });
      expect(rzpBad.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe("Strict CORS Allowlist", () => {
  it("allows *.proffkit.com, proffkit.com, verified custom domains, and localhost; rejects evil/spoofed origins and never returns *", async () => {
    const allowedDomains = ["book.grandpalace.in"];

    expect(await isAllowedCorsOrigin("https://proffkit.com")).toBe(true);
    expect(await isAllowedCorsOrigin("https://app.proffkit.com")).toBe(true);
    expect(await isAllowedCorsOrigin("https://stay.goa.proffkit.com")).toBe(
      true,
    );
    expect(await isAllowedCorsOrigin("http://localhost:3000")).toBe(true);
    expect(await isAllowedCorsOrigin("http://127.0.0.1:5173")).toBe(true);
    expect(
      await isAllowedCorsOrigin("https://book.grandpalace.in", {
        allowedCustomDomains: allowedDomains,
      }),
    ).toBe(true);

    expect(await isAllowedCorsOrigin("*")).toBe(false);
    expect(await isAllowedCorsOrigin("https://evil.com")).toBe(false);
    expect(await isAllowedCorsOrigin("https://proffkit.com.evil.com")).toBe(
      false,
    );
    expect(await isAllowedCorsOrigin("http://proffkit.com")).toBe(false);

    const app = buildApiServer({
      allowedCustomDomains: allowedDomains,
      logLevel: "silent",
    });

    try {
      const okOrigin = await app.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://app.proffkit.com" },
      });
      expect(okOrigin.statusCode).toBe(200);
      expect(okOrigin.headers["access-control-allow-origin"]).toBe(
        "https://app.proffkit.com",
      );
      expect(okOrigin.headers["access-control-allow-origin"]).not.toBe("*");

      const customOk = await app.inject({
        method: "OPTIONS",
        url: "/health",
        headers: { origin: "https://book.grandpalace.in" },
      });
      expect(customOk.statusCode).toBe(204);
      expect(customOk.headers["access-control-allow-origin"]).toBe(
        "https://book.grandpalace.in",
      );

      const evilGet = await app.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://evil.com" },
      });
      expect(evilGet.headers["access-control-allow-origin"]).toBeUndefined();

      const evilPreflight = await app.inject({
        method: "OPTIONS",
        url: "/health",
        headers: { origin: "https://proffkit.com.evil.com" },
      });
      expect(evilPreflight.statusCode).toBe(403);
      expect(
        evilPreflight.headers["access-control-allow-origin"],
      ).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
