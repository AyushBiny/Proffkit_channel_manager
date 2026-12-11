import { ValidationError } from "@proffkit/core";
import { describe, expect, it, vi } from "vitest";
import {
  ChannexSafeTitleSchema,
  createChannexConfig,
  createChannexHttpClient,
  type FetchLike,
} from "../src/index.js";

const VALID_GROUP_ID = "11111111-2222-4333-8444-555555555555";

describe("@proffkit/channex-client config hostname guard", () => {
  it("allows staging.channex.io for development and staging, and app.channex.io for production", () => {
    const stagingCfg = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io/api/v1/",
      apiKey: "test-key",
      defaultGroupId: VALID_GROUP_ID,
    });
    expect(stagingCfg.hostname).toBe("staging.channex.io");
    expect(stagingCfg.baseUrl).toBe("https://staging.channex.io/api/v1");

    const prodCfg = createChannexConfig({
      appEnv: "production",
      baseUrl: "https://app.channex.io",
      apiKey: "test-key",
      defaultGroupId: VALID_GROUP_ID,
    });
    expect(prodCfg.hostname).toBe("app.channex.io");
  });

  it("blocks cross-environment and spoofed hostnames strictly", () => {
    expect(() =>
      createChannexConfig({
        appEnv: "production",
        baseUrl: "https://staging.channex.io",
        apiKey: "test-key",
        defaultGroupId: VALID_GROUP_ID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "development",
        baseUrl: "https://app.channex.io",
        apiKey: "test-key",
        defaultGroupId: VALID_GROUP_ID,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      createChannexConfig({
        appEnv: "staging",
        baseUrl: "https://staging.channex.io.evil.com",
        apiKey: "test-key",
        defaultGroupId: VALID_GROUP_ID,
      }),
    ).toThrow(ValidationError);
  });
});

describe("@proffkit/channex-client sanitize & http wrapper", () => {
  it("strips script tags, template braces, SQL comment markers, and semicolons", () => {
    expect(
      ChannexSafeTitleSchema.parse(
        "  <script>alert(1)</script>Deluxe {{7*7}} Suite -- drop; </script> ",
      ),
    ).toBe("Deluxe Suite drop");
  });

  it("injects user-api-key and Content-Type: application/json on every request", async () => {
    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "mock-api-key-value",
      defaultGroupId: VALID_GROUP_ID,
    });

    const mockFetch = vi.fn<FetchLike>(async () => {
      return new Response(JSON.stringify({ data: { id: "prop-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = createChannexHttpClient(config, mockFetch);
    const res = await client.post("/api/v1/properties", {
      title: "Demo Hotel",
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ data: { id: "prop-1" } });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const firstCall = mockFetch.mock.calls[0];
    expect(firstCall?.[0]).toBe("https://staging.channex.io/api/v1/properties");
    const init = firstCall?.[1];
    expect(init?.headers).toMatchObject({
      "user-api-key": "mock-api-key-value",
      "Content-Type": "application/json",
    });
  });
});
