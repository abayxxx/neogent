import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("published credential examples", () => {
  it("contains placeholders instead of live-shaped credentials", async () => {
    // Given the environment template distributed with the project
    // When its OpenRouter setting is inspected
    const example = await readFile(new URL("../../.env.example", import.meta.url), "utf8");

    // Then no live-shaped key is present
    expect(example).toContain("OPENROUTER_API_KEY=");
    expect(example).not.toMatch(/sk-or-v1-[A-Za-z0-9_-]{20,}/);
  });
});
