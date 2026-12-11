import { describe, expect, it } from "vitest";
import type { AuthRedisClient } from "../../apps/cloud-worker/dist/api/auth.route.js";
import {
  InMemoryAuthStateStore,
  signAccessToken,
} from "../../apps/cloud-worker/dist/api/middleware/require-auth.js";
import {
  computeCashfreeHmacSignature,
  computeChannexHmacSignature,
  computeRazorpayHmacSignature,
} from "../../apps/cloud-worker/dist/api/middleware/verify-webhook.js";
import { buildApiServer } from "../../apps/cloud-worker/dist/api.js";
import { redisKeys } from "../../apps/cloud-worker/dist/redis-keys.js";
import * as coreRoot from "../../packages/core/dist/index.js";
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  verifyPassword,
} from "../../packages/core/dist/server.js";

const MASTER_KEY_HEX = "0123456789abcdef".repeat(4);
const JWT_SECRET = "gate15_jwt_signing_secret_minimum_32_chars";
const CHANNEX_SECRET_PRIMARY = "channex_primary_secret_gate15";
const CHANNEX_SECRET_ROTATING = "channex_rotating_secret_gate15";
const CASHFREE_SECRET = "cashfree_webhook_secret_gate15";
const RAZORPAY_SECRET = "razorpay_webhook_secret_gate15";

class TestAuthRedis implements AuthRedisClient {
  readonly store = new Map<string, string>();
  readonly ttls = new Map<string, number>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(
    key: string,
    value: string,
    expiryMode?: "EX",
    ttlSeconds?: number,
  ): Promise<"OK"> {
    this.store.set(key, value);
    if (expiryMode === "EX" && ttlSeconds !== undefined) {
      this.ttls.set(key, ttlSeconds);
    }
    return "OK";
  }

  async del(key: string): Promise<number> {
    this.ttls.delete(key);
    return this.store.delete(key) ? 1 : 0;
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.store.get(key) ?? "0") + 1;
    this.store.set(key, String(next));
    return next;
  }

  async expire(key: string, seconds: number): Promise<number> {
    this.ttls.set(key, seconds);
    return 1;
  }

  async getdel(key: string): Promise<string | null> {
    const val = this.store.get(key) ?? null;
    if (val !== null) {
      this.store.delete(key);
      this.ttls.delete(key);
    }
    return val;
  }
}

function flipLastHexByte(hex: string): string {
  const lastTwo = hex.slice(-2);
  const flipped = (Number.parseInt(lastTwo, 16) ^ 0x01)
    .toString(16)
    .padStart(2, "0");
  return `${hex.slice(0, -2)}${flipped}`;
}

describe("Gate 15: Security Vault, Zero-SaaS Auth, RBAC, Dual-Sig Webhooks & Strict CORS", () => {
  it("enforces AES-256-GCM 1-byte tamper detection, fresh 12-byte IV, scrypt password hashing, and @proffkit/core root boundary", async () => {
    const plaintext = "chx_live_api_key_secret_9876543210";
    const enc1 = encryptSecret(plaintext, MASTER_KEY_HEX);
    const enc2 = encryptSecret(plaintext, MASTER_KEY_HEX);

    expect(enc1).not.toBe(enc2);

    const parts1 = enc1.split(":");
    const parts2 = enc2.split(":");
    expect(parts1).toHaveLength(3);
    expect(parts2).toHaveLength(3);
    const [iv1, tag1, ct1] = parts1 as [string, string, string];
    const [iv2] = parts2 as [string, string, string];
    // 12-byte random IV = 24 hex chars, distinct per call
    expect(iv1).toHaveLength(24);
    expect(iv2).toHaveLength(24);
    expect(iv1).not.toBe(iv2);
    // 16-byte GCM authTag = 32 hex chars
    expect(tag1).toHaveLength(32);

    expect(decryptSecret(enc1, MASTER_KEY_HEX)).toBe(plaintext);
    expect(decryptSecret(enc2, MASTER_KEY_HEX)).toBe(plaintext);

    // 1-byte tamper in ciphertext MUST throw
    const tamperedCiphertext = `${iv1}:${tag1}:${flipLastHexByte(ct1)}`;
    expect(() => decryptSecret(tamperedCiphertext, MASTER_KEY_HEX)).toThrow();

    // 1-byte tamper in authTag MUST throw
    const tamperedTag = `${iv1}:${flipLastHexByte(tag1)}:${ct1}`;
    expect(() => decryptSecret(tamperedTag, MASTER_KEY_HEX)).toThrow();

    // scrypt password hashing
    const pwHash = await hashPassword("Proffkit#Owner2026!");
    expect(await verifyPassword("Proffkit#Owner2026!", pwHash)).toBe(true);
    expect(await verifyPassword("WrongPassword#2026!", pwHash)).toBe(false);

    // Core boundary: server-only crypto must NOT be reachable from root "."
    const rootExports = coreRoot as Record<string, unknown>;
    expect(rootExports.encryptSecret).toBeUndefined();
    expect(rootExports.decryptSecret).toBeUndefined();
    expect(rootExports.hashPassword).toBeUndefined();
    expect(rootExports.verifyPassword).toBeUndefined();
  });

  it("enforces JWT tenant scoping (IDOR shield) on PUT /api/v1/rates/master", async () => {
    const authStore = new InMemoryAuthStateStore();
    const authRedis = new TestAuthRedis();
    const passwordHash = await hashPassword("OwnerPass123!");

    await authStore.createUser({
      id: "user_owner_a",
      email: "owner.a@proffkit.com",
      passwordHash,
      sessionVersion: 1,
      active: true,
    });
    await authStore.upsertMembership({
      hotelId: "hotel_A",
      userId: "user_owner_a",
      role: "OWNER",
      active: true,
    });
    await authRedis.set(redisKeys.staffSessionVersion("user_owner_a"), "1");

    const app = buildApiServer({
      jwtSecret: JWT_SECRET,
      authStore,
      authRedis,
      logLevel: "silent",
    });

    try {
      const tokenA = signAccessToken(
        {
          userId: "user_owner_a",
          hotelId: "hotel_A",
          role: "OWNER",
          sessionVersion: 1,
          clientSurface: "DESKTOP",
        },
        JWT_SECRET,
      );

      const res = await app.inject({
        method: "PUT",
        url: "/api/v1/rates/master",
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          hotel_id: "hotel_B",
          hotelId: "hotel_B",
          ratePlanId: "rp_standard",
          dateFrom: "2026-12-20",
          dateTo: "2026-12-25",
          rateMinorUnits: "250000",
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        updated: boolean;
        hotelId: string;
        ratePlanId: string;
      }>();
      expect(body.updated).toBe(true);
      expect(body.hotelId).toBe("hotel_A");
      expect(body.hotelId).not.toBe("hotel_B");
    } finally {
      await app.close();
    }
  });

  it("enforces instant staff revocation via staff:sv:{user_id} and fails closed when Redis + AuthStateStore cannot verify user", async () => {
    const authStore = new InMemoryAuthStateStore();
    const authRedis = new TestAuthRedis();
    const passwordHash = await hashPassword("ManagerPass123!");

    await authStore.createUser({
      id: "user_mgr_1",
      email: "manager@proffkit.com",
      passwordHash,
      sessionVersion: 1,
      active: true,
    });
    await authStore.upsertMembership({
      hotelId: "hotel_A",
      userId: "user_mgr_1",
      role: "MANAGER",
      active: true,
    });
    await authRedis.set(redisKeys.staffSessionVersion("user_mgr_1"), "1");

    const app = buildApiServer({
      jwtSecret: JWT_SECRET,
      authStore,
      authRedis,
      logLevel: "silent",
    });

    try {
      const validToken = signAccessToken(
        {
          userId: "user_mgr_1",
          hotelId: "hotel_A",
          role: "MANAGER",
          sessionVersion: 1,
          clientSurface: "DESKTOP",
        },
        JWT_SECRET,
      );

      const beforeRevoke = await app.inject({
        method: "GET",
        url: "/api/v1/exports/csv",
        headers: { authorization: `Bearer ${validToken}` },
      });
      expect(beforeRevoke.statusCode).toBe(200);

      // Increment staff:sv:{user_id} in Redis -> immediate 401 Session Revoked
      await authRedis.set(redisKeys.staffSessionVersion("user_mgr_1"), "2");
      const afterRevoke = await app.inject({
        method: "GET",
        url: "/api/v1/exports/csv",
        headers: { authorization: `Bearer ${validToken}` },
      });
      expect(afterRevoke.statusCode).toBe(401);
      expect(afterRevoke.body).toMatch(/Session Revoked/i);

      // Missing staff:sv:{user_id} in Redis + absent user in AuthStateStore -> fail-closed 401
      const ghostToken = signAccessToken(
        {
          userId: "user_ghost_deleted",
          hotelId: "hotel_A",
          role: "OWNER",
          sessionVersion: 1,
          clientSurface: "DESKTOP",
        },
        JWT_SECRET,
      );
      expect(
        await authRedis.get(
          redisKeys.staffSessionVersion("user_ghost_deleted"),
        ),
      ).toBeNull();
      const ghostRes = await app.inject({
        method: "GET",
        url: "/api/v1/exports/csv",
        headers: { authorization: `Bearer ${ghostToken}` },
      });
      expect(ghostRes.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("enforces 3-layer Receptionist lockdown, 5-fail 429 lockout, and single-use 300s OTT", async () => {
    const authStore = new InMemoryAuthStateStore();
    const authRedis = new TestAuthRedis();
    const ownerPw = await hashPassword("OwnerPass123!");
    const recepPw = await hashPassword("RecepPass123!");

    await authStore.createUser({
      id: "owner_1",
      email: "owner@hotel.com",
      passwordHash: ownerPw,
      sessionVersion: 1,
      active: true,
    });
    await authStore.upsertMembership({
      hotelId: "hotel_A",
      userId: "owner_1",
      role: "OWNER",
      active: true,
    });
    await authRedis.set(redisKeys.staffSessionVersion("owner_1"), "1");

    await authStore.createUser({
      id: "recep_1",
      email: "recep1@hotel.com",
      passwordHash: recepPw,
      sessionVersion: 1,
      active: true,
    });
    await authStore.upsertMembership({
      hotelId: "hotel_A",
      userId: "recep_1",
      role: "RECEPTIONIST",
      active: true,
    });
    await authRedis.set(redisKeys.staffSessionVersion("recep_1"), "1");

    const app = buildApiServer({
      jwtSecret: JWT_SECRET,
      authStore,
      authRedis,
      logLevel: "silent",
    });

    try {
      // Layer 1: RECEPTIONIST logging in on MOBILE -> 403
      const mobileLogin = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "recep1@hotel.com",
          password: "RecepPass123!",
          hotelId: "hotel_A",
          clientSurface: "MOBILE",
        },
      });
      expect(mobileLogin.statusCode).toBe(403);

      // Layer 1 (allowed): RECEPTIONIST logging in on DESKTOP -> 200
      const desktopLogin = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "recep1@hotel.com",
          password: "RecepPass123!",
          hotelId: "hotel_A",
          clientSurface: "DESKTOP",
        },
      });
      expect(desktopLogin.statusCode).toBe(200);
      const recepToken = desktopLogin.json<{ accessToken: string }>()
        .accessToken;

      // Layer 2: Inviting 2nd RECEPTIONIST succeeds (201), inviting 3rd -> 422
      const ownerToken = signAccessToken(
        {
          userId: "owner_1",
          hotelId: "hotel_A",
          role: "OWNER",
          sessionVersion: 1,
          clientSurface: "DESKTOP",
        },
        JWT_SECRET,
      );

      const invite2 = await app.inject({
        method: "POST",
        url: "/api/v1/auth/staff/invite",
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          email: "recep2@hotel.com",
          password: "Recep2Password!",
          role: "RECEPTIONIST",
        },
      });
      expect(invite2.statusCode).toBe(201);

      const invite3 = await app.inject({
        method: "POST",
        url: "/api/v1/auth/staff/invite",
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          email: "recep3@hotel.com",
          password: "Recep3Password!",
          role: "RECEPTIONIST",
        },
      });
      expect(invite3.statusCode).toBe(422);

      // Layer 3: RECEPTIONIST blocked (403) on master rates, ARI restrictions, channel rules, and CSV exports
      const blockedEndpoints: Array<{
        method: "GET" | "POST" | "PUT";
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        {
          method: "PUT",
          url: "/api/v1/rates/master",
          payload: {
            ratePlanId: "rp_1",
            dateFrom: "2026-12-20",
            dateTo: "2026-12-21",
            rateMinorUnits: "100000",
          },
        },
        {
          method: "PUT",
          url: "/api/v1/hotels/hotel_A/ari/restrictions",
          payload: {
            updates: [
              {
                ratePlanId: "rp_1",
                dateFrom: "2026-12-20",
                dateTo: "2026-12-21",
                stopSell: true,
              },
            ],
          },
        },
        {
          method: "POST",
          url: "/api/v1/hotels/hotel_A/ari/channel-rules",
          payload: {
            channelCode: "BDC",
            ratePlanId: "rp_1",
            adjustmentType: "PERCENT",
            adjustmentValue: 10,
          },
        },
        {
          method: "GET",
          url: "/api/v1/exports/csv",
        },
      ];

      for (const ep of blockedEndpoints) {
        const res = await app.inject({
          method: ep.method,
          url: ep.url,
          headers: { authorization: `Bearer ${recepToken}` },
          ...(ep.payload !== undefined ? { payload: ep.payload } : {}),
        });
        expect(res.statusCode, `${ep.method} ${ep.url} must return 403`).toBe(
          403,
        );
      }

      // 6th failed login within 15 minutes -> 429 (auth:lockout:{identifier})
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const failed = await app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: {
            email: "owner@hotel.com",
            password: "WrongPassword!",
            hotelId: "hotel_A",
            clientSurface: "DESKTOP",
          },
        });
        expect(failed.statusCode).toBe(401);
      }
      expect(
        authRedis.store.get(redisKeys.authLockout("owner@hotel.com")),
      ).toBe("5");

      const sixthAttempt = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          email: "owner@hotel.com",
          password: "OwnerPass123!",
          hotelId: "hotel_A",
          clientSurface: "DESKTOP",
        },
      });
      expect(sixthAttempt.statusCode).toBe(429);

      // Single-use OTT (auth:ott:{token}, 300s) works once, fails on reuse (401)
      const ottMint = await app.inject({
        method: "POST",
        url: "/api/v1/auth/ott",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(ottMint.statusCode).toBe(201);
      const { ott, expiresIn } = ottMint.json<{
        ott: string;
        expiresIn: number;
      }>();
      expect(expiresIn).toBe(300);
      expect(authRedis.ttls.get(redisKeys.authOneTimeToken(ott))).toBe(300);

      const firstExchange = await app.inject({
        method: "POST",
        url: "/api/v1/auth/ott/exchange",
        payload: { ott, clientSurface: "WEB" },
      });
      expect(firstExchange.statusCode).toBe(200);
      expect(
        firstExchange.json<{ accessToken: string }>().accessToken,
      ).toBeTruthy();

      const secondExchange = await app.inject({
        method: "POST",
        url: "/api/v1/auth/ott/exchange",
        payload: { ott, clientSurface: "WEB" },
      });
      expect(secondExchange.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("enforces dual-signature Channex HMAC, Cashfree & Razorpay HMAC, and strict CORS allowlist (never '*')", async () => {
    const fixedNow = 1_760_000_000;
    const app = buildApiServer({
      channexWebhookSecret: [CHANNEX_SECRET_PRIMARY, CHANNEX_SECRET_ROTATING],
      cashfreeWebhookSecret: CASHFREE_SECRET,
      razorpayWebhookSecret: RAZORPAY_SECRET,
      allowedCustomDomains: ["booking.myhostel.in"],
      nowSeconds: () => fixedNow,
      logLevel: "silent",
    });

    try {
      const channexBody = JSON.stringify({
        event: "booking",
        property_id: "prop_A",
      });
      const ts = String(fixedNow);
      const sigPrimary = computeChannexHmacSignature(
        channexBody,
        ts,
        CHANNEX_SECRET_PRIMARY,
      );
      const sigRotating = computeChannexHmacSignature(
        channexBody,
        ts,
        CHANNEX_SECRET_ROTATING,
      );
      const dummyBadSig = "0".repeat(64);

      // Primary signature passes
      const chx1 = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": `${sigPrimary},${dummyBadSig}`,
        },
        payload: channexBody,
      });
      expect(chx1.statusCode).toBe(202);

      // Rotating 2nd signature passes
      const chx2 = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": `${dummyBadSig},${sigRotating}`,
        },
        payload: channexBody,
      });
      expect(chx2.statusCode).toBe(202);

      // 1-character body tamper -> 401
      const tamperedBody = channexBody.replace("prop_A", "prop_B");
      const chxTamper = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": sigPrimary,
        },
        payload: tamperedBody,
      });
      expect(chxTamper.statusCode).toBe(401);

      // Wrong signature -> 401
      const chxWrong = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": dummyBadSig,
        },
        payload: channexBody,
      });
      expect(chxWrong.statusCode).toBe(401);

      // Short / malformed signature MUST return 401 cleanly (never crash timingSafeEqual)
      const chxShort = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": ts,
          "x-hmac-signature-256": "abc123",
        },
        payload: channexBody,
      });
      expect(chxShort.statusCode).toBe(401);

      // Timestamp > ±5 min (301s old) -> 401
      const staleTs = String(fixedNow - 301);
      const staleSig = computeChannexHmacSignature(
        channexBody,
        staleTs,
        CHANNEX_SECRET_PRIMARY,
      );
      const chxStale = await app.inject({
        method: "POST",
        url: "/webhooks/channex",
        headers: {
          "content-type": "application/json",
          "x-hmac-timestamp": staleTs,
          "x-hmac-signature-256": staleSig,
        },
        payload: channexBody,
      });
      expect(chxStale.statusCode).toBe(401);

      // Cashfree HMAC: valid passes, tampered fails 401
      const cfBody = JSON.stringify({ order_id: "cf_ord_1", status: "PAID" });
      const cfSig = computeCashfreeHmacSignature(cfBody, ts, CASHFREE_SECRET);
      const cfOk = await app.inject({
        method: "POST",
        url: "/webhooks/cashfree",
        headers: {
          "content-type": "application/json",
          "x-webhook-timestamp": ts,
          "x-webhook-signature": cfSig,
        },
        payload: cfBody,
      });
      expect(cfOk.statusCode).toBe(202);

      const cfBad = await app.inject({
        method: "POST",
        url: "/webhooks/cashfree",
        headers: {
          "content-type": "application/json",
          "x-webhook-timestamp": ts,
          "x-webhook-signature": cfSig,
        },
        payload: cfBody.replace("cf_ord_1", "cf_ord_2"),
      });
      expect(cfBad.statusCode).toBe(401);

      // Razorpay HMAC: valid passes, tampered fails 401
      const rpBody = JSON.stringify({ event: "payment.captured" });
      const rpSig = computeRazorpayHmacSignature(rpBody, RAZORPAY_SECRET);
      const rpOk = await app.inject({
        method: "POST",
        url: "/webhooks/razorpay",
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": rpSig,
        },
        payload: rpBody,
      });
      expect(rpOk.statusCode).toBe(202);

      const rpBad = await app.inject({
        method: "POST",
        url: "/webhooks/razorpay",
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": "short-bad-sig",
        },
        payload: rpBody,
      });
      expect(rpBad.statusCode).toBe(401);

      // Strict CORS allowlist: allows https://app.proffkit.com & verified custom domain, rejects unknown origins, NEVER returns '*'
      const allowedApp = await app.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://app.proffkit.com" },
      });
      expect(allowedApp.statusCode).toBe(200);
      expect(allowedApp.headers["access-control-allow-origin"]).toBe(
        "https://app.proffkit.com",
      );

      const allowedCustom = await app.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://booking.myhostel.in" },
      });
      expect(allowedCustom.statusCode).toBe(200);
      expect(allowedCustom.headers["access-control-allow-origin"]).toBe(
        "https://booking.myhostel.in",
      );

      const blockedUnknown = await app.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://evil-attacker.example.com" },
      });
      expect(
        blockedUnknown.headers["access-control-allow-origin"],
      ).toBeUndefined();
      expect(blockedUnknown.headers["access-control-allow-origin"]).not.toBe(
        "*",
      );

      const blockedPreflight = await app.inject({
        method: "OPTIONS",
        url: "/health",
        headers: { origin: "https://evil-attacker.example.com" },
      });
      expect(blockedPreflight.statusCode).toBe(403);
      expect(
        blockedPreflight.headers["access-control-allow-origin"],
      ).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
