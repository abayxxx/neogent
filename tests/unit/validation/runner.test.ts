import { describe, expect, it } from "vitest";
import { ValidationRunner } from "../../../server/validation/runner.ts";
import { ControlledSandbox } from "../../../server/validation/sandbox.ts";

describe("ValidationRunner options", () => {
  const valid = {
    concurrency: 1,
    outputBytes: 128,
    sandbox: new ControlledSandbox(),
    timeoutMs: 1_000,
  } as const;

  it("rejects nonpositive and fractional limits", () => {
    expect(() => new ValidationRunner({ ...valid, timeoutMs: 0 })).toThrow(/timeout/i);
    expect(() => new ValidationRunner({ ...valid, timeoutMs: 1.5 })).toThrow(/timeout/i);
    expect(() => new ValidationRunner({ ...valid, outputBytes: 0 })).toThrow(/output cap/i);
    expect(() => new ValidationRunner({ ...valid, outputBytes: 1.5 })).toThrow(/output cap/i);
  });
});
