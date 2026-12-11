import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyDesktopOfflineLicense } from "../../apps/desktop/dist/license/verify-ed25519.js";
import * as coreRoot from "../../packages/core/dist/index.js";
import {
  CURRENCY_DECIMALS,
  calculateGstPaise,
  formatChannexDecimal,
  getHotelEntitlements,
  getRoomTierPolicy,
  ValidationError,
} from "../../packages/core/dist/index.js";
import {
  generateLicenseKeyPair,
  type OfflineLicensePayload,
  signOfflineLicense,
  verifyOfflineLicense,
} from "../../packages/core/dist/server.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function collectFilesRecursive(
  dirPath: string,
  extensions: ReadonlySet<string>,
): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) {
    return results;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist") {
        results.push(...collectFilesRecursive(fullPath, extensions));
      }
    } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results;
}

function expectValidationError422(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ValidationError);
  if (caught instanceof ValidationError) {
    expect(caught.statusCode).toBe(422);
  }
}

function mutateSingleChar(value: string, index: number): string {
  const original = value.charAt(index);
  const replacement = original === "A" ? "B" : "A";
  return `${value.slice(0, index)}${replacement}${value.slice(index + 1)}`;
}

describe("Gate 8: Core Domain, Money/GST, Entitlements, Ed25519 License & Boundaries", () => {
  it("enforces exact integer GST math, rejects floats & negatives with 422, and formats multi-decimal currencies (INR/JPY/BHD/IDR)", () => {
    expect(calculateGstPaise(119910, 12)).toBe(14389);
    expect(calculateGstPaise(119910n, 12)).toBe(14389n);

    expectValidationError422(() => calculateGstPaise(1199.1, 12));
    expectValidationError422(() => calculateGstPaise(-100, 12));
    expectValidationError422(() => calculateGstPaise(-100n, 12));

    expectValidationError422(() => formatChannexDecimal(1199.1, "INR"));
    expectValidationError422(() => formatChannexDecimal(-1, "INR"));
    expectValidationError422(() => formatChannexDecimal(-1n, "INR"));

    expect(formatChannexDecimal(350000n, "INR")).toBe("3500.00");
    expect(formatChannexDecimal(12000n, "JPY")).toBe("12000");
    expect(formatChannexDecimal(15500n, "BHD")).toBe("15.500");
    expect(CURRENCY_DECIMALS.IDR).toBe(0);
    expect(formatChannexDecimal(750000n, "IDR")).toBe("750000");
  });

  it("maps LicenseStatus entitlements (DESK_ONLY_OWNED lifetime, TRIAL_7D 7d grace, SUSPENDED all false) and RoomTierPolicy (Tier 1/2/3)", () => {
    expect(getHotelEntitlements("DESK_ONLY_OWNED")).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: false,
      directWebsite: false,
      ownerMobileApp: false,
      offlineGraceDays: null,
    });

    expect(getHotelEntitlements("TRIAL_7D")).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: true,
      directWebsite: true,
      ownerMobileApp: true,
      offlineGraceDays: 7,
    });

    expect(getHotelEntitlements("SUSPENDED")).toEqual({
      desktopOfflinePms: false,
      otaChannelSync: false,
      directWebsite: false,
      ownerMobileApp: false,
      offlineGraceDays: 0,
    });

    const tier1Min = getRoomTierPolicy(1);
    const tier1Max = getRoomTierPolicy(10);
    expect(tier1Min.tier).toBe("TIER_1");
    expect(tier1Max.tier).toBe("TIER_1");
    expect(tier1Max.maxRooms).toBe(10);

    const tier2Min = getRoomTierPolicy(11);
    const tier2Max = getRoomTierPolicy(60);
    expect(tier2Min.tier).toBe("TIER_2");
    expect(tier2Max.tier).toBe("TIER_2");
    expect(tier2Max.minRooms).toBe(11);
    expect(tier2Max.maxRooms).toBe(60);

    const tier3 = getRoomTierPolicy(61);
    expect(tier3.tier).toBe("TIER_3");
    expect(tier3.minRooms).toBe(61);
    expect(tier3.maxRooms).toBeNull();

    expectValidationError422(() => getRoomTierPolicy(0));
    expectValidationError422(() => getRoomTierPolicy(-5));
    expectValidationError422(() => getRoomTierPolicy(10.5));
  });

  it("signs and verifies Ed25519 offline licenses via @proffkit/core/server and fails closed on 1-char payload or signature tamper", () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const otherKeyPair = generateLicenseKeyPair();

    const payload: OfflineLicensePayload = {
      hotelId: "hotel-proffkit-001",
      licenseStatus: "DESK_ONLY_OWNED",
      maxRooms: 42,
      issuedAtUtc: "2026-01-01T00:00:00.000Z",
      expiresAtUtc: null,
    };

    const signed = signOfflineLicense(payload, privateKeyPem);
    expect(signed.algorithm).toBe("ed25519");
    expect(verifyOfflineLicense(signed, publicKeyPem)).toBe(true);

    // 1-char tamper in payload
    const tamperedPayload = {
      ...signed,
      payload: {
        ...signed.payload,
        hotelId: mutateSingleChar(signed.payload.hotelId, 0),
      },
    };
    expect(verifyOfflineLicense(tamperedPayload, publicKeyPem)).toBe(false);

    // 1-char tamper in signature
    const tamperedSignature = {
      ...signed,
      signatureBase64: mutateSingleChar(signed.signatureBase64, 5),
    };
    expect(verifyOfflineLicense(tamperedSignature, publicKeyPem)).toBe(false);

    // Wrong public key
    expect(verifyOfflineLicense(signed, otherKeyPair.publicKeyPem)).toBe(false);
  });

  it("desktop verifier rejects TRIAL_7D clock rollback and expiry while keeping DESK_ONLY_OWNED permanently unlocked", () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();

    const trialSigned = signOfflineLicense<OfflineLicensePayload>(
      {
        hotelId: "hotel-trial-1",
        licenseStatus: "TRIAL_7D",
        maxRooms: 18,
        issuedAtUtc: "2026-06-01T00:00:00.000Z",
        expiresAtUtc: "2026-06-08T00:00:00.000Z",
      },
      privateKeyPem,
    );

    const trialOk = verifyDesktopOfflineLicense({
      signedLicense: trialSigned,
      publicKeyPem,
      lastSeenUtc: "2026-06-03T10:00:00.000Z",
      nowUtc: "2026-06-03T12:00:00.000Z",
    });
    expect(trialOk.valid).toBe(true);
    expect(trialOk.entitlements?.offlineGraceDays).toBe(7);

    // Clock rollback (nowUtc < lastSeenUtc) MUST reject TRIAL_7D
    const trialRollback = verifyDesktopOfflineLicense({
      signedLicense: trialSigned,
      publicKeyPem,
      lastSeenUtc: "2026-06-04T12:00:00.000Z",
      nowUtc: "2026-06-04T11:59:59.000Z",
    });
    expect(trialRollback.valid).toBe(false);
    expect(trialRollback.reason).toBe("CLOCK_ROLLBACK");
    expect(trialRollback.entitlements).toBeNull();

    // Expired trial MUST reject
    const trialExpired = verifyDesktopOfflineLicense({
      signedLicense: trialSigned,
      publicKeyPem,
      lastSeenUtc: "2026-06-07T00:00:00.000Z",
      nowUtc: "2026-06-09T00:00:00.000Z",
    });
    expect(trialExpired.valid).toBe(false);
    expect(trialExpired.reason).toBe("TRIAL_EXPIRED");

    // DESK_ONLY_OWNED stays unlocked permanently (no expiry, no rollback lockout)
    const deskOwnedSigned = signOfflineLicense<OfflineLicensePayload>(
      {
        hotelId: "hotel-desk-lifetime",
        licenseStatus: "DESK_ONLY_OWNED",
        maxRooms: 25,
        issuedAtUtc: "2026-01-01T00:00:00.000Z",
        expiresAtUtc: null,
      },
      privateKeyPem,
    );

    const deskFuture = verifyDesktopOfflineLicense({
      signedLicense: deskOwnedSigned,
      publicKeyPem,
      lastSeenUtc: "2040-01-01T00:00:00.000Z",
      nowUtc: "2099-12-31T23:59:59.000Z",
    });
    expect(deskFuture.valid).toBe(true);
    expect(deskFuture.licenseStatus).toBe("DESK_ONLY_OWNED");
    expect(deskFuture.entitlements).toEqual({
      desktopOfflinePms: true,
      otaChannelSync: false,
      directWebsite: false,
      ownerMobileApp: false,
      offlineGraceDays: null,
    });

    const deskWithEarlierClock = verifyDesktopOfflineLicense({
      signedLicense: deskOwnedSigned,
      publicKeyPem,
      lastSeenUtc: "2040-01-01T00:00:00.000Z",
      nowUtc: "2035-01-01T00:00:00.000Z",
    });
    expect(deskWithEarlierClock.valid).toBe(true);
    expect(deskWithEarlierClock.entitlements?.desktopOfflinePms).toBe(true);
  });

  it("enforces @proffkit/core root crypto isolation, desktop renderer boundaries, and root package.json prepare hook", () => {
    const coreSrcFiles = collectFilesRecursive(
      path.join(REPO_ROOT, "packages", "core", "src"),
      new Set([".ts"]),
    ).filter((f) => !f.endsWith("server.ts") && !f.endsWith(".test.ts"));

    for (const file of coreSrcFiles) {
      const src = fs.readFileSync(file, "utf8");
      expect(src, `${file} must not import node:crypto`).not.toMatch(
        /["']node:crypto["']/,
      );
    }

    const coreDistIndex = fs.readFileSync(
      path.join(REPO_ROOT, "packages", "core", "dist", "index.js"),
      "utf8",
    );
    expect(coreDistIndex).not.toContain("node:crypto");
    expect(coreRoot).not.toHaveProperty("signOfflineLicense");
    expect(coreRoot).not.toHaveProperty("verifyOfflineLicense");

    const desktopRenderer = fs.readFileSync(
      path.join(REPO_ROOT, "apps", "desktop", "src", "index.tsx"),
      "utf8",
    );
    expect(desktopRenderer).not.toContain("@proffkit/core/server");
    expect(desktopRenderer).not.toContain("@proffkit/db");
    expect(desktopRenderer).not.toContain("@proffkit/channex-client");

    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(rootPkg.scripts?.prepare).toBe(
      "git config core.hooksPath .githooks",
    );
    expect(rootPkg.dependencies).toBeUndefined();
    expect(rootPkg.devDependencies).not.toHaveProperty("@proffkit/db");
    expect(rootPkg.devDependencies).not.toHaveProperty(
      "@proffkit/channex-client",
    );
  });

  it("enforces compile-time 4-field TenantContext strictness via tsc --noEmit", () => {
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpDir = path.join(
      REPO_ROOT,
      "tests",
      "verification",
      `.tmp-tenant-tsc-${suffix}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });

    const fixturePath = path.join(tmpDir, "invalid-tenant-context.ts");
    const tsconfigPath = path.join(tmpDir, "tsconfig.json");
    const tscBin = path.join(
      REPO_ROOT,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );

    try {
      fs.writeFileSync(
        fixturePath,
        [
          'import type { TenantContext } from "../../../packages/core/dist/index.js";',
          "export function requireTenant(ctx: TenantContext): string {",
          "  return ctx.hotelId;",
          "}",
          "// Missing hotelId MUST fail TypeScript compilation",
          'export const brokenCall = requireTenant({ userId: "u-1", role: "OWNER", sessionVersion: 1 });',
          "",
        ].join("\n"),
        "utf8",
      );

      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            extends: "../../../tsconfig.base.json",
            compilerOptions: { noEmit: true },
            include: ["./invalid-tenant-context.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );

      const res = spawnSync(tscBin, ["--noEmit", "-p", tsconfigPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        shell: process.platform === "win32",
      });
      expect(res.status).not.toBe(0);
      expect(`${res.stdout ?? ""}\n${res.stderr ?? ""}`).toMatch(
        /TS2345|hotelId/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
