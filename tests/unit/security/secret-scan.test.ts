import { describe, expect, it } from "vitest";
import { scanPatchForSecrets } from "../../../server/security/secret-scan.ts";

describe("generated patch secret scan", () => {
  it("blocks credential patterns without returning their values", () => {
    const credential = ["ghp", "AbCdEf0123456789AbCdEf0123456789AbCdEf"].join("_");
    const result = scanPatchForSecrets(`+TOKEN=${credential}\n`);
    expect(result).toEqual({ passed: false, findingCount: 2 });
    expect(JSON.stringify(result)).not.toContain(credential);
  });

  it("allows ordinary code and documented placeholders", () => {
    expect(scanPatchForSecrets('+const value = "safe";\n')).toEqual({
      passed: true,
      findingCount: 0,
    });
    expect(scanPatchForSecrets("+API_TOKEN=your-token-placeholder\n").passed).toBe(true);
  });

  it("does not block removal of a pre-existing credential", () => {
    const removed = ["ghp", "AbCdEf0123456789AbCdEf0123456789AbCdEf"].join("_");
    expect(scanPatchForSecrets(`-TOKEN=${removed}\n+TOKEN=your-token-placeholder\n`).passed).toBe(
      true,
    );
  });

  it("detects quoted camel-case credential assignments", () => {
    const value = ["abcdefghijkl", "mnopqrstuv"].join("");
    expect(scanPatchForSecrets(`+const apiKey = "${value}";\n`).passed).toBe(false);
    expect(scanPatchForSecrets(`+{"password":"${value}"}\n`).passed).toBe(false);
  });

  it("does not suppress credentials merely containing a placeholder-like substring", () => {
    const value = ["real", "fake", "credential", "value"].join("-");
    expect(scanPatchForSecrets(`+PASSWORD="${value}"\n`).passed).toBe(false);
  });
});
