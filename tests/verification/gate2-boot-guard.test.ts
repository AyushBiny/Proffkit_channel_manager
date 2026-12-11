import { describe, expect, it } from "vitest";
import { parseEnv } from "../../apps/cloud-worker/dist/env.js";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const VALID_JWT_SECRET = "a".repeat(32);
const VALID_ENCRYPTION_MASTER_KEY = "0123456789abcdef".repeat(4);
const VALID_CHANNEX_WEBHOOK_SECRET = "channex_webhook_secret_test_1234";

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
    CHANNEX_API_KEY: "test_channex_api_key_placeholder",
    PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: VALID_UUID,
    CHANNEX_WEBHOOK_SECRET: VALID_CHANNEX_WEBHOOK_SECRET,
    ...overrides,
  };
}

describe("Gate 2: Boot Guard Matrix (apps/cloud-worker/src/env.ts)", () => {
  it("crashes immediately when JWT_SECRET is shorter than 32 characters", () => {
    expect(() => parseEnv(makeBaseEnv({ JWT_SECRET: "x".repeat(31) }))).toThrow(
      /JWT_SECRET|32/i,
    );
  });

  it("crashes immediately when CHANNEX_API_KEY is missing or blank", () => {
    expect(() => parseEnv(makeBaseEnv({ CHANNEX_API_KEY: undefined }))).toThrow(
      /CHANNEX_API_KEY|Required/i,
    );

    expect(() => parseEnv(makeBaseEnv({ CHANNEX_API_KEY: "" }))).toThrow(
      /CHANNEX_API_KEY/i,
    );
  });

  it("crashes immediately when PROFFKIT_DEFAULT_CHANNEX_GROUP_ID is not a valid UUID", () => {
    expect(() =>
      parseEnv(
        makeBaseEnv({ PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: "not-a-valid-uuid" }),
      ),
    ).toThrow(/UUID/i);
  });

  it("crashes immediately on APP_ENV=production + https://staging.channex.io", () => {
    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "production",
          NODE_ENV: "production",
          CHANNEX_BASE_URL: "https://staging.channex.io",
        }),
      ),
    ).toThrow(/app\.channex\.io|hostname|production/i);
  });

  it("crashes immediately on APP_ENV=development + https://app.channex.io", () => {
    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "development",
          NODE_ENV: "development",
          CHANNEX_BASE_URL: "https://app.channex.io",
        }),
      ),
    ).toThrow(/staging\.channex\.io|hostname|development/i);
  });

  it("crashes immediately on spoofed Channex hostnames (never .includes())", () => {
    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "staging",
          NODE_ENV: "production",
          CHANNEX_BASE_URL: "https://staging.channex.io.evil.com",
        }),
      ),
    ).toThrow();

    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "production",
          NODE_ENV: "production",
          CHANNEX_BASE_URL: "https://app.channex.io.evil.com",
        }),
      ),
    ).toThrow();

    expect(() =>
      parseEnv(
        makeBaseEnv({
          APP_ENV: "staging",
          NODE_ENV: "production",
          CHANNEX_BASE_URL: "http://staging.channex.io",
        }),
      ),
    ).toThrow();
  });

  it("succeeds cleanly on APP_ENV=staging + NODE_ENV=production + https://staging.channex.io", () => {
    const config = parseEnv(
      makeBaseEnv({
        APP_ENV: "staging",
        NODE_ENV: "production",
        CHANNEX_BASE_URL: "https://staging.channex.io",
      }),
    );

    expect(config.APP_ENV).toBe("staging");
    expect(config.NODE_ENV).toBe("production");
    expect(config.channex.hostname).toBe("staging.channex.io");
    expect(config.channex.defaultGroupId).toBe(VALID_UUID);
  });

  it("succeeds cleanly on APP_ENV=production + NODE_ENV=production + https://app.channex.io", () => {
    const config = parseEnv(
      makeBaseEnv({
        APP_ENV: "production",
        NODE_ENV: "production",
        CHANNEX_BASE_URL: "https://app.channex.io",
      }),
    );

    expect(config.APP_ENV).toBe("production");
    expect(config.channex.hostname).toBe("app.channex.io");
  });
});
