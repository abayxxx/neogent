import { createHash } from "node:crypto";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadValidationManifest,
  resolveValidationCommand,
  validateManifestDigest,
} from "../../../server/validation/manifest.ts";
import { makeTempDirectory, removeTempDirectories } from "./support.ts";

afterEach(removeTempDirectories);

describe("validation manifest", () => {
  it("parses an allowlisted script into a contained executable and fixed argv", async () => {
    const root = await makeTempDirectory();
    const bin = path.join(root, "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    const executable = path.join(bin, "vitest");
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    const bytes = '{"scripts":{"test":"vitest run --coverage=false","deploy":"vitest run"}}';
    await writeFile(path.join(root, "package.json"), bytes);

    const manifest = await loadValidationManifest(root, ["test"]);
    const command = await resolveValidationCommand(root, manifest, "test");

    expect(manifest.digest).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(command).toEqual({
      name: "test",
      program: await realpath(executable),
      argv: ["run", "--coverage=false"],
    });
    expect(manifest.commands).not.toHaveProperty("deploy");
  });

  it.each([
    ["postinstall", "vitest run"],
    ["deploy", "vite build"],
    ["test", "echo safe && touch escaped"],
    ["test", "TOKEN=value vitest run"],
    ["test", "npx vitest run"],
    ["test", "npm install"],
    ["test", "vitest run $(curl example.test)"],
    ["test", "vitest run; deploy"],
    ["test", "vitest --download"],
    ["test", "vitest ../../outside"],
    ["test", "vitest https://example.test/config"],
    ["test", "vitest --config=/tmp/outside.ts"],
  ])("rejects forbidden or shell-shaped script %s", async (name, command) => {
    const root = await makeTempDirectory();
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { [name]: command } }),
    );
    await expect(loadValidationManifest(root, [name])).rejects.toThrow(/not allowlisted|unsafe/i);
  });

  it("allows configuration to narrow but never expand the allowlist", async () => {
    const root = await makeTempDirectory();
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run"}}');
    await expect(loadValidationManifest(root, ["deploy"])).rejects.toThrow(/not allowlisted/i);
  });

  it("rejects a manifest changed after the trusted snapshot", async () => {
    const root = await makeTempDirectory();
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run"}}');
    const manifest = await loadValidationManifest(root, ["test"]);
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run --watch"}}');
    await expect(validateManifestDigest(root, manifest.digest)).rejects.toThrow(/changed/i);
  });

  it("rejects malformed package manifests", async () => {
    const root = await makeTempDirectory();
    await writeFile(path.join(root, "package.json"), "{not-json");
    await expect(loadValidationManifest(root)).rejects.toThrow(/valid JSON/i);
    await writeFile(path.join(root, "package.json"), '{"scripts":[]}');
    await expect(loadValidationManifest(root)).rejects.toThrow(/scripts must be an object/i);
    for (const value of ["null", "[]", '"text"']) {
      await writeFile(path.join(root, "package.json"), value);
      await expect(loadValidationManifest(root)).rejects.toThrow(/must be an object/i);
    }
    await writeFile(path.join(root, "package.json"), '{"scripts":null}');
    await expect(loadValidationManifest(root)).rejects.toThrow(/scripts must be an object/i);
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":""}}');
    await expect(loadValidationManifest(root, ["test"])).rejects.toThrow(/invalid/i);
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { test: `vitest ${"x".repeat(2_100)}` } }),
    );
    await expect(loadValidationManifest(root, ["test"])).rejects.toThrow(/invalid/i);
  });

  it("restricts node to its built-in test runner", async () => {
    const root = await makeTempDirectory();
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"node script.js"}}');
    await expect(loadValidationManifest(root, ["test"])).rejects.toThrow(/restricted/i);
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"node --test"}}');
    await expect(loadValidationManifest(root, ["test"])).resolves.toMatchObject({
      commands: { test: { programName: "node", argv: ["--test"] } },
    });
  });

  it("rejects use of a snapshot with a different worktree", async () => {
    const first = await makeTempDirectory();
    const second = await makeTempDirectory();
    await writeFile(path.join(first, "package.json"), '{"scripts":{"test":"vitest run"}}');
    await writeFile(path.join(second, "package.json"), '{"scripts":{"test":"vitest run"}}');
    const manifest = await loadValidationManifest(first, ["test"]);
    await expect(resolveValidationCommand(second, manifest, "test")).rejects.toThrow(
      /another worktree/i,
    );
  });

  it("returns a deeply frozen trusted snapshot", async () => {
    const root = await makeTempDirectory();
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run"}}');
    const manifest = await loadValidationManifest(root, ["test"]);
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.commands)).toBe(true);
    expect(Object.isFrozen(manifest.commands.test)).toBe(true);
    expect(Object.isFrozen(manifest.commands.test?.argv)).toBe(true);
  });

  it("reparses package bytes rather than trusting a caller-fabricated command", async () => {
    const root = await makeTempDirectory();
    const bin = path.join(root, "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    for (const name of ["vitest", "evil"]) {
      await writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    }
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run"}}');
    const trusted = await loadValidationManifest(root, ["test"]);
    const fabricated = {
      ...trusted,
      commands: { test: { name: "test", programName: "evil", argv: [] } },
    } as unknown as typeof trusted;
    await expect(resolveValidationCommand(root, fabricated, "test")).resolves.toMatchObject({
      program: await realpath(path.join(bin, "vitest")),
      argv: ["run"],
    });
  });

  it("rejects executable symlink escapes", async () => {
    const root = await makeTempDirectory();
    const outside = await makeTempDirectory();
    await mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
    const target = path.join(outside, "vitest");
    await writeFile(target, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await import("node:fs/promises").then(({ symlink }) =>
      symlink(target, path.join(root, "node_modules", ".bin", "vitest")),
    );
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run"}}');
    const manifest = await loadValidationManifest(root, ["test"]);
    await expect(resolveValidationCommand(root, manifest, "test")).rejects.toThrow(/outside/i);
  });
});
