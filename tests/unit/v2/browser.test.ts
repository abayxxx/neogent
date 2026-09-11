import { describe, expect, it } from "vitest";
import { openUrlInBrowser } from "../../../server/v2/browser.ts";

describe("v2 Browser Opener", () => {
  it("rejects non-http/https URLs", async () => {
    expect(await openUrlInBrowser("javascript:alert(1)")).toBe(false);
    expect(await openUrlInBrowser("file:///etc/passwd")).toBe(false);
    expect(await openUrlInBrowser("not-a-url")).toBe(false);
  });

  it("handles valid HTTP/HTTPS URLs across platforms", async () => {
    // Should return boolean without throwing
    const result = await openUrlInBrowser("https://example.com/pull-requests/1");
    expect(typeof result).toBe("boolean");
  });
});
