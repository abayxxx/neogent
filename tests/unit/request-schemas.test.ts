import { describe, expect, it } from "vitest";
import { configRequestSchema, modelsRequestSchema } from "../../server/request-schemas.ts";

describe("provider request schemas", () => {
  it("accepts saved custom URLs on https and loopback http", () => {
    // Given supported custom provider URLs
    const httpsResult = configRequestSchema.safeParse({
      baseUrl: "https://gateway.example.com/v1",
      provider: "custom",
    });
    const loopbackResult = configRequestSchema.safeParse({
      baseUrl: "http://127.0.0.1:11434/v1",
      provider: "custom",
    });

    // Then both boundary parses succeed
    expect(httpsResult.success).toBe(true);
    expect(loopbackResult.success).toBe(true);
  });

  it("rejects malformed URLs and non-loopback plaintext destinations", () => {
    // Given unsafe custom provider URLs
    const malformedResult = modelsRequestSchema.safeParse({
      baseUrl: "not-a-url",
      provider: "custom",
    });
    const plaintextRemoteResult = configRequestSchema.safeParse({
      baseUrl: "http://example.com/v1",
      provider: "custom",
    });

    // Then the boundary rejects them before any outbound call
    expect(malformedResult.success).toBe(false);
    expect(plaintextRemoteResult.success).toBe(false);
  });
});
