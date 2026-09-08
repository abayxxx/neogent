import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyDirectApiPatch } from "../../../server/agents/direct-api-patch.ts";

const directories: string[] = [];
afterEach(async () =>
  Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  ),
);

async function worktree(): Promise<string> {
  const created = await mkdtemp(path.join(tmpdir(), "neogent-direct-patch-"));
  directories.push(created);
  return realpath(created);
}

describe("direct API patch applier", () => {
  it("atomically creates, replaces, and deletes only regular worktree files", async () => {
    const root = await worktree();
    await writeFile(path.join(root, "existing.txt"), "old");
    await writeFile(path.join(root, "delete.txt"), "remove");
    await applyDirectApiPatch(root, [
      { operation: "write", path: "nested/new.txt", content: "new" },
      { operation: "write", path: "existing.txt", content: "replaced" },
      { operation: "delete", path: "delete.txt" },
    ]);
    await expect(readFile(path.join(root, "nested/new.txt"), "utf8")).resolves.toBe("new");
    await expect(readFile(path.join(root, "existing.txt"), "utf8")).resolves.toBe("replaced");
    await expect(readFile(path.join(root, "delete.txt"), "utf8")).rejects.toThrow();
  });

  it.each(["", ".", "../escape", "/tmp/escape", `a${"x".repeat(1_024)}`, "bad\0path"])(
    "rejects invalid path %j",
    async (unsafePath) => {
      const root = await worktree();
      await expect(
        applyDirectApiPatch(root, [{ operation: "write", path: unsafePath, content: "no" }]),
      ).rejects.toThrow(/path|target/);
    },
  );

  it("rejects symlink, directory, and non-directory parent targets before writes", async () => {
    const root = await worktree();
    await mkdir(path.join(root, "directory"));
    await writeFile(path.join(root, "parent-file"), "file");
    await symlink(path.join(root, "parent-file"), path.join(root, "linked"));
    for (const unsafePath of ["directory", "linked", "parent-file/child"]) {
      await expect(
        applyDirectApiPatch(root, [{ operation: "write", path: unsafePath, content: "no" }]),
      ).rejects.toThrow(/unsafe|ENOTDIR/);
    }
  });

  it("rejects operation-count and aggregate-byte limits before mutation", async () => {
    const root = await worktree();
    await expect(
      applyDirectApiPatch(
        root,
        Array.from({ length: 65 }, (_, index) => ({
          operation: "write" as const,
          path: `file-${index}`,
          content: "x",
        })),
      ),
    ).rejects.toThrow("too large");
    await expect(
      applyDirectApiPatch(root, [
        { operation: "write", path: "large.txt", content: "x".repeat(1024 * 1024 + 1) },
      ]),
    ).rejects.toThrow("too large");
    await expect(readFile(path.join(root, "large.txt"), "utf8")).rejects.toThrow();
  });
});
