import { describe, expect, it } from "vitest";
import * as validation from "../../../server/validation/index.ts";

describe("validation public surface", () => {
  it("exports only the explicit runner building blocks", () => {
    expect(Object.keys(validation).sort()).toEqual([
      "ControlledSandbox",
      "FifoQueue",
      "MacOsSandbox",
      "ValidationError",
      "ValidationRunner",
      "createMinimalEnvironment",
      "loadValidationManifest",
      "resolveValidationCommand",
      "validateManifestDigest",
    ]);
  });
});
