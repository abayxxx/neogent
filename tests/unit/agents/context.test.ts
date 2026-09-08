import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectDirectApiContext } from "../../../server/agents/context.ts";

const directories: string[] = [];
afterEach(async () =>
  Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  ),
);

describe("direct API repository context", () => {
  it("collects deterministic text while excluding secrets, binaries, dependencies, and symlinks", async () => {
    const created = await mkdtemp(path.join(tmpdir(), "neogent-context-"));
    directories.push(created);
    const root = await realpath(created);
    await mkdir(path.join(root, "src"));
    await mkdir(path.join(root, "node_modules"));
    await writeFile(path.join(root, "src", "a.ts"), "export const value = 1;\n");
    const privateKeyHeader = ["-----BEGIN", " PRIVATE KEY-----"].join("");
    await writeFile(
      path.join(root, "src", "secret.ts"),
      `${["to", "ken"].join("")} = 'context-secret-placeholder';\n`,
    );
    await writeFile(
      path.join(root, ".env.production"),
      `${["API", "TOKEN"].join("_")}=should-never-leave\n`,
    );
    await writeFile(path.join(root, ".envrc"), "export POSTGRES_CONNECTION=should-never-leave\n");
    await writeFile(path.join(root, "id_rsa"), "private credential\n");
    await writeFile(
      path.join(root, "certificate.pem"),
      `${privateKeyHeader}\nshould-never-leave\n`,
    );
    await writeFile(
      path.join(root, "src", "embedded.txt"),
      `${privateKeyHeader}\nshould-never-leave\n`,
    );
    await writeFile(path.join(root, "binary.bin"), Buffer.from([0, 1, 2]));
    await writeFile(path.join(root, "node_modules", "ignored.js"), "ignored");
    await symlink(path.join(root, "src", "a.ts"), path.join(root, "linked.ts"));

    const files = await collectDirectApiContext(root);
    expect(files.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(JSON.stringify(files)).not.toContain("context-secret-placeholder");
    expect(JSON.stringify(files)).not.toContain("should-never-leave");
  });

  it("bounds individual files and total file count", async () => {
    const created = await mkdtemp(path.join(tmpdir(), "neogent-context-bounds-"));
    directories.push(created);
    const root = await realpath(created);
    await writeFile(path.join(root, "000-oversized.txt"), "x".repeat(32 * 1024 + 1));
    await Promise.all(
      Array.from({ length: 201 }, (_, index) =>
        writeFile(path.join(root, `small-${String(index).padStart(3, "0")}.txt`), "safe\n"),
      ),
    );
    const files = await collectDirectApiContext(root);
    expect(files).toHaveLength(200);
    expect(files.some((file) => file.path === "000-oversized.txt")).toBe(false);
  });
});
