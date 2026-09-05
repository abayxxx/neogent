import { describe, expect, it } from "vitest";
import { boundedAuditDetails, capUtf8Output, redactValue } from "../../../server/jobs/redaction.ts";

describe("bounded redaction", () => {
  it("recursively redacts credential-shaped keys and values without mutation", () => {
    const input = {
      authorization: "Bearer abcdefghijklmnop",
      nested: [{ password: "hunter2", safe: "hello" }],
      url: "https://user:secret@example.test/path?token=abcdefghi",
    };
    const result = redactValue(input);
    expect(result).toEqual({
      authorization: "[REDACTED]",
      nested: [{ password: "[REDACTED]", safe: "hello" }],
      url: "https://%5BREDACTED%5D@example.test/path?token=%5BREDACTED%5D",
    });
    expect(input.nested[0]?.password).toBe("hunter2");
  });

  it("caps output by UTF-8 bytes without splitting a character", () => {
    const output = capUtf8Output("a😀b", 5);
    expect(output).toEqual({ text: "a😀", truncated: true, originalBytes: 6 });
    expect(Buffer.byteLength(output.text)).toBeLessThanOrEqual(5);
  });

  it("fails closed for circular and excessively deep values", () => {
    const circular: { secret?: unknown; self?: unknown } = { secret: "visible" };
    circular.self = circular;
    expect(redactValue(circular)).toEqual({ secret: "[REDACTED]", self: "[REDACTED]" });
    expect(
      redactValue({ a: { b: { c: { d: { e: { f: { g: { h: { i: "deep" } } } } } } } } }),
    ).toEqual({
      a: { b: { c: { d: { e: { f: { g: { h: "[REDACTED]" } } } } } } },
    });
    expect(redactValue(undefined)).toBe("undefined");
  });

  it("bounds every audit string and serialized array, including non-URL query secrets", () => {
    expect(redactValue("failure?token=abcdefghij next")).toBe("failure?token=[REDACTED] next");
    expect(redactValue("GITHUB_TOKEN=supersecret DATABASE_PASSWORD=hunter2")).toBe(
      "GITHUB_TOKEN=[REDACTED] DATABASE_PASSWORD=[REDACTED]",
    );
    expect(
      boundedAuditDetails(
        { message: "abcdefghijklmnopqrstuvwxyz", items: ["abcdefghijklmnopqrstuvwxyz"] },
        8,
      ),
    ).toEqual({
      "/message": "abcdefgh",
      "$truncated:/message": true,
      "/items/0": "abcdefgh",
      "$truncated:/items/0": true,
    });
  });

  it("redacts standalone provider-token families without relying on field names", () => {
    const tokens = [
      ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
      ["github_pat_", "11_AA0bbCC1ddEE2ffGG3hhII4jjKK5llMM6nnOO7pp"].join(""),
      ["npm_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
      ["xoxb-", "123456789012-123456789012-AbCdEfGhIjKlMnOpQrStUvWx"].join(""),
      ["glpat-", "A1b2C3d4E5f6G7h8I9j0"].join(""),
      ["AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O"].join(""),
      ["ATATT3", "xFfGF0A1b2C3d4E5f6G7h8I9j0K"].join(""),
      ["sk-ant-api03-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
      ["sk-proj-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
    ];
    for (const token of tokens) expect(redactValue(`failure ${token}`)).toBe("failure [REDACTED]");
  });

  it("fails closed on high-entropy output and isolates caller keys from truncation metadata", () => {
    const opaque = ["Q7vN2kL9pR4mT8xC", "5zB1wF6jH3sD0aY"].join("");
    expect(redactValue(`runner emitted ${opaque}`, "stdout")).toBe("runner emitted [REDACTED]");
    expect(redactValue(`model emitted ${opaque}`, "modelOutput")).toBe("model emitted [REDACTED]");
    expect(redactValue(`issue mentions ${opaque}`, "description")).toBe(`issue mentions ${opaque}`);
    expect(
      boundedAuditDetails(
        {
          output: "abcdefghijklmnopqrstuvwxyz",
          outputTruncated: false,
          nested: { output: opaque },
        },
        8,
      ),
    ).toEqual({
      "/output": "abcdefgh",
      "$truncated:/output": true,
      "/outputTruncated": false,
      "/nested/output": "[REDACTE",
      "$truncated:/nested/output": true,
    });
  });
});
