import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../../apps/cloud-worker/dist/env.js";
import * as rootErrors from "../../packages/channex-client/dist/errors.js";
import {
  CHANNEX_ARI_TIMEOUT_MS,
  CHANNEX_STANDARD_TIMEOUT_MS,
  ChannexSafeTitleSchema,
  createChannexConfig,
  createChannexHttpClient,
  getRequiredCooldownSeconds,
  parseRateLimitHeader,
  sanitizeChannexTitle,
} from "../../packages/channex-client/dist/index.js";
import * as provisionErrors from "../../packages/channex-client/dist/provision/errors.js";
import { ValidationError } from "../../packages/core/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const VALID_JWT_SECRET = "a".repeat(32);
const VALID_ENCRYPTION_MASTER_KEY = "0123456789abcdef".repeat(4);
const VALID_CHANNEX_WEBHOOK_SECRET = "channex_webhook_secret_gate12_12";

function makeBaseEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    APP_ENV: "development",
    NODE_ENV: "development",
    DATABASE_URL:
      "postgresql://proffkit:proffkit_dev_password@127.0.0.1:5432/proffkit",
    REDIS_URL: "redis://127.0.0.1:6379",
    JWT_SECRET: VALID_JWT_SECRET,
    ENCRYPTION_MASTER_KEY: VALID_ENCRYPTION_MASTER_KEY,
    CHANNEX_BASE_URL: "https://staging.channex.io",
    CHANNEX_API_KEY: "test_channex_api_key_gate12",
    PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: VALID_UUID,
    CHANNEX_WEBHOOK_SECRET: VALID_CHANNEX_WEBHOOK_SECRET,
    ...overrides,
  };
}

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("Gate 12: Channex Boot Guard, Sanitization, Dynamic RateLimit & Pure Boundary", () => {
  it("crashes on boot (ValidationError) for APP_ENV=production + https://staging.channex.io/api/v1 and spoofed hosts", () => {
    let directErr: unknown;
    try {
      createChannexConfig({
        appEnv: "production",
        baseUrl: "https://staging.channex.io/api/v1",
        apiKey: "prod_key_123",
        defaultGroupId: VALID_UUID,
      });
    } catch (err) {
      directErr = err;
    }
    expect(directErr).toBeInstanceOf(ValidationError);

    let envErr: unknown;
    try {
      parseEnv(
        makeBaseEnv({
          APP_ENV: "production",
          NODE_ENV: "production",
          CHANNEX_BASE_URL: "https://staging.channex.io/api/v1",
        }),
      );
    } catch (err) {
      envErr = err;
    }
    expect(envErr).toBeInstanceOf(ValidationError);

    // Opposite mismatch + spoofed hostname + non-HTTPS must also throw ValidationError
    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "https://app.channex.io/api/v1",
        apiKey: "staging_key_123",
        defaultGroupId: VALID_UUID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "production",
        baseUrl: "https://app.channex.io.evil.com/api/v1",
        apiKey: "prod_key_123",
        defaultGroupId: VALID_UUID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "http://staging.channex.io/api/v1",
        apiKey: "staging_key_123",
        defaultGroupId: VALID_UUID,
      }),
    ).toThrow(ValidationError);
  });

  it("honors APP_ENV=staging even when NODE_ENV=production, strips /api/v1, and avoids /api/v1/api/v1 duplication", async () => {
    const env = parseEnv(
      makeBaseEnv({
        APP_ENV: "staging",
        NODE_ENV: "production",
        CHANNEX_BASE_URL: "https://staging.channex.io/api/v1",
      }),
    );

    expect(env.APP_ENV).toBe("staging");
    expect(env.NODE_ENV).toBe("production");
    expect(env.channex.hostname).toBe("staging.channex.io");
    expect(env.channex.baseUrl).toBe("https://staging.channex.io");

    // Trailing slash variant also strips /api/v1 cleanly
    const configWithTrailingSlash = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io/api/v1/",
      apiKey: "staging_key_slash",
      defaultGroupId: VALID_UUID,
    });
    expect(configWithTrailingSlash.baseUrl).toBe("https://staging.channex.io");

    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = createChannexHttpClient(env.channex, mockFetch);
    await client.get("/api/v1/properties");

    expect(requestedUrls).toEqual([
      "https://staging.channex.io/api/v1/properties",
    ]);
    expect(requestedUrls[0]).not.toContain("/api/v1/api/v1");
  });

  it("enforces default timeout constants ariTimeoutMs === 10_000 and standardTimeoutMs === 15_000", () => {
    expect(CHANNEX_ARI_TIMEOUT_MS).toBe(10_000);
    expect(CHANNEX_STANDARD_TIMEOUT_MS).toBe(15_000);

    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io/api/v1",
      apiKey: "timeout_test_key",
      defaultGroupId: VALID_UUID,
    });

    expect(config.ariTimeoutMs).toBe(10_000);
    expect(config.standardTimeoutMs).toBe(15_000);
  });

  it("ChannexSafeTitleSchema strips <script>, <img onerror>, {{...}}, --, and ; before any HTTP call", () => {
    const primaryDirty = "Hotel <script>alert(1)</script> {{7*7}}; DROP TABLE";
    const primaryClean = ChannexSafeTitleSchema.parse(primaryDirty);

    expect(primaryClean).not.toContain("<script");
    expect(primaryClean).not.toContain("</script>");
    expect(primaryClean).not.toContain("alert(1)");
    expect(primaryClean).not.toContain("{{");
    expect(primaryClean).not.toContain("}}");
    expect(primaryClean).not.toContain(";");
    expect(primaryClean).toBe("Hotel DROP TABLE");

    const imgAndSqlDirty =
      "Royal <img src=x onerror=alert(1)> Palace -- <SCRIPT>evil()</SCRIPT> {{tenant.key}} Suite";
    const imgAndSqlClean = ChannexSafeTitleSchema.parse(imgAndSqlDirty);

    expect(imgAndSqlClean).not.toContain("<img");
    expect(imgAndSqlClean).not.toContain("onerror");
    expect(imgAndSqlClean).not.toContain("--");
    expect(imgAndSqlClean).not.toContain("<SCRIPT");
    expect(imgAndSqlClean).not.toContain("evil()");
    expect(imgAndSqlClean).not.toContain("{{");
    expect(imgAndSqlClean).not.toContain("}}");
    expect(imgAndSqlClean).toBe("Royal Palace Suite");
    expect(sanitizeChannexTitle(imgAndSqlDirty)).toBe(imgAndSqlClean);
  });

  it("dynamically parses unknown RateLimit header policies and computes (t + 1) * 1000 pause when r <= 1", () => {
    const header = '"property-burst-10s";r=1;t=12, "api-key-minute";r=550;t=40';
    const entries = parseRateLimitHeader(header);

    expect(entries).toEqual([
      { policy: "property-burst-10s", remaining: 1, resetSeconds: 12 },
      { policy: "api-key-minute", remaining: 550, resetSeconds: 40 },
    ]);

    const pauseSeconds = getRequiredCooldownSeconds(entries);
    expect(pauseSeconds).toBe(13);
    expect(pauseSeconds * 1000).toBe(13_000);

    // Completely invented future Channex policy names with zero hardcoding
    const futureEntries = parseRateLimitHeader(
      '"unknown-edge-burst-2027";r=0;t=25, "another-policy";r=1;t=7, "plenty-left";r=99;t=59',
    );
    expect(futureEntries).toHaveLength(3);
    expect(getRequiredCooldownSeconds(futureEntries)).toBe(26);

    // When all policies have remaining >= 2, required cooldown is strictly 0
    const healthyEntries = parseRateLimitHeader(
      '"unknown-policy-a";r=2;t=30, "unknown-policy-b";r=400;t=55',
    );
    expect(getRequiredCooldownSeconds(healthyEntries)).toBe(0);
  });

  it("proves packages/channex-client preserves pure boundary (0 ioredis, 0 @proffkit/db, 0 axios, 0 setTimeout/while retry loops)", () => {
    const pkgJsonPath = path.join(
      REPO_ROOT,
      "packages",
      "channex-client",
      "package.json",
    );
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };

    const allDeps = {
      ...pkgJson.dependencies,
      ...pkgJson.devDependencies,
      ...pkgJson.peerDependencies,
    };

    expect(allDeps.ioredis).toBeUndefined();
    expect(allDeps["@proffkit/db"]).toBeUndefined();
    expect(allDeps.axios).toBeUndefined();

    const srcDir = path.join(REPO_ROOT, "packages", "channex-client", "src");
    const tsFiles = collectTsFiles(srcDir);
    expect(tsFiles.length).toBeGreaterThanOrEqual(7);

    for (const filePath of tsFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      const rel = path.relative(REPO_ROOT, filePath);

      expect(content, `${rel} must not import or mention ioredis`).not.toMatch(
        /\bioredis\b/,
      );
      expect(
        content,
        `${rel} must not import or mention @proffkit/db`,
      ).not.toContain("@proffkit/db");
      expect(content, `${rel} must not import or mention axios`).not.toMatch(
        /\baxios\b/,
      );
      expect(content, `${rel} must not call setTimeout`).not.toMatch(
        /\bsetTimeout\s*\(/,
      );
      expect(content, `${rel} must not call setInterval`).not.toMatch(
        /\bsetInterval\s*\(/,
      );
      expect(
        content,
        `${rel} must not contain while(...) retry loops`,
      ).not.toMatch(/\bwhile\s*\(/);
    }
  });

  it("shares identical === instanceof classes between root errors.ts and provision/errors.ts for all 5 Channex error classes", () => {
    expect(provisionErrors.ChannexAuthHaltedError).toBe(
      rootErrors.ChannexAuthHaltedError,
    );
    expect(provisionErrors.ChannexRateLimitError).toBe(
      rootErrors.ChannexRateLimitError,
    );
    expect(provisionErrors.ChannexReprovisionRequiredError).toBe(
      rootErrors.ChannexReprovisionRequiredError,
    );
    expect(provisionErrors.ChannexNonRetryableError).toBe(
      rootErrors.ChannexNonRetryableError,
    );
    expect(provisionErrors.ChannexTransientError).toBe(
      rootErrors.ChannexTransientError,
    );

    expect(new provisionErrors.ChannexAuthHaltedError()).toBeInstanceOf(
      rootErrors.ChannexAuthHaltedError,
    );
    expect(
      new provisionErrors.ChannexRateLimitError({ retryAfterSeconds: 5 }),
    ).toBeInstanceOf(rootErrors.ChannexRateLimitError);
    expect(
      new provisionErrors.ChannexReprovisionRequiredError(),
    ).toBeInstanceOf(rootErrors.ChannexReprovisionRequiredError);
    expect(
      new provisionErrors.ChannexNonRetryableError(422, "bad payload"),
    ).toBeInstanceOf(rootErrors.ChannexNonRetryableError);
    expect(
      new provisionErrors.ChannexTransientError({ message: "upstream 503" }),
    ).toBeInstanceOf(rootErrors.ChannexTransientError);
  });

  it("verifies root .gitignore includes *.tsbuildinfo and next-env.d.ts and root package.json has zero @proffkit/db or @proffkit/channex-client", () => {
    const gitignore = fs.readFileSync(
      path.join(REPO_ROOT, ".gitignore"),
      "utf8",
    );
    const gitignoreLines = gitignore.split(/\r?\n/).map((line) => line.trim());

    expect(gitignoreLines).toContain("*.tsbuildinfo");
    expect(gitignoreLines).toContain("next-env.d.ts");

    const rootPkgJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };

    const allRootDeps = {
      ...rootPkgJson.dependencies,
      ...rootPkgJson.devDependencies,
      ...rootPkgJson.peerDependencies,
      ...rootPkgJson.optionalDependencies,
    };

    expect(allRootDeps["@proffkit/db"]).toBeUndefined();
    expect(allRootDeps["@proffkit/channex-client"]).toBeUndefined();
  });
});
