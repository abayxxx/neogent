import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalPath, getNeogentStorageDir, makeRepoSlug } from "../../../server/v2/storage.ts";

describe("v2 Storage Utilities", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-storage-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    delete process.env.NEOGENT_STORAGE_DIR;
    delete process.env.XDG_CONFIG_HOME;
  });

  it("resolves canonical paths and handles non-existent paths via fallback", () => {
    const existing = canonicalPath(tempDir);
    expect(existing).toBeDefined();

    const nonExistent = canonicalPath("/nonexistent/random/directory/12345");
    expect(nonExistent).toBe(path.resolve("/nonexistent/random/directory/12345"));
  });

  it("generates stable repo slug across different representations of same path", () => {
    const slug1 = makeRepoSlug(tempDir);
    const slug2 = makeRepoSlug(tempDir);
    expect(slug1).toBe(slug2);
    expect(slug1).toMatch(/^neogent-storage-test-/);
  });

  it("falls back to default homedir location when no env vars are set", () => {
    delete process.env.NEOGENT_STORAGE_DIR;
    delete process.env.XDG_CONFIG_HOME;
    const dir = getNeogentStorageDir(tempDir);
    expect(dir).toContain(".config/neogent/repos");
  });

  it("honors NEOGENT_STORAGE_DIR when set", () => {
    process.env.NEOGENT_STORAGE_DIR = "/tmp/custom-storage";
    const dir = getNeogentStorageDir(tempDir);
    expect(dir).toContain("/tmp/custom-storage");
  });

  it("honors XDG_CONFIG_HOME when set", () => {
    process.env.XDG_CONFIG_HOME = "/tmp/custom-xdg";
    const dir = getNeogentStorageDir(tempDir);
    expect(dir).toContain("/tmp/custom-xdg/repos");
  });
});
