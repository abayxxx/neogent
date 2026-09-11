import { describe, expect, it } from "vitest";
import { colorizeDiff } from "../../../server/v2/diff.ts";

describe("v2 Diff Colorizer", () => {
  it("returns empty string on empty diff", () => {
    expect(colorizeDiff("")).toBe("");
    expect(colorizeDiff("   ")).toBe("");
  });

  it("colorizes addition, deletion, hunk header, and git header lines", () => {
    const diff = [
      "diff --git a/src/index.ts b/src/index.ts",
      "index 0123456..789abcd 100644",
      "--- a/src/index.ts",
      "+++ b/src/index.ts",
      "@@ -1,3 +1,4 @@",
      " unchanged line",
      "-removed line",
      "+added line",
    ].join("\n");

    const colored = colorizeDiff(diff);
    expect(colored).toContain("\x1b[32m+added line\x1b[0m");
    expect(colored).toContain("\x1b[31m-removed line\x1b[0m");
    expect(colored).toContain("\x1b[36m@@ -1,3 +1,4 @@\x1b[0m");
    expect(colored).toContain("\x1b[1m\x1b[37m+++ b/src/index.ts\x1b[0m");
    expect(colored).toContain("\x1b[1m\x1b[33mdiff --git a/src/index.ts b/src/index.ts\x1b[0m");
    expect(colored).toContain(" unchanged line");
  });
});
