import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlledSandbox, MacOsSandbox } from "../../../server/validation/sandbox.ts";
import { makeTempDirectory, removeTempDirectories } from "./support.ts";

afterEach(removeTempDirectories);

describe("validation process sandboxes", () => {
  it("keeps the controlled test invocation as an argument array", async () => {
    await expect(
      new ControlledSandbox().prepare({
        program: "/trusted/tool",
        argv: ["run", "; touch nope"],
        worktree: "/work",
        privateDirectory: "/private",
        runtimeDirectory: "/runtime",
      }),
    ).resolves.toEqual({ program: "/trusted/tool", argv: ["run", "; touch nope"] });
  });

  it("fails closed off macOS", async () => {
    const sandbox = new MacOsSandbox({ platform: "linux" });
    await expect(
      sandbox.prepare({
        program: "/tool",
        argv: [],
        worktree: "/work",
        privateDirectory: "/tmp",
        runtimeDirectory: "/runtime",
      }),
    ).rejects.toThrow(/unavailable/i);
  });

  it("fails closed when sandbox-exec is missing", async () => {
    const sandbox = new MacOsSandbox({
      platform: "darwin",
      access: async () => {
        throw new Error("missing");
      },
    });
    await expect(
      sandbox.prepare({
        program: "/tool",
        argv: [],
        worktree: "/work",
        privateDirectory: "/tmp",
        runtimeDirectory: "/runtime",
      }),
    ).rejects.toThrow(/failed closed/i);
  });

  it("writes a fail-closed profile with only explicit readable roots", async () => {
    const privateDirectory = await makeTempDirectory();
    const sandbox = new MacOsSandbox({ platform: "darwin", access: async () => undefined });
    const invocation = await sandbox.prepare({
      program: "/trusted/tool",
      argv: ["run"],
      worktree: '/trusted/work"tree',
      privateDirectory,
      runtimeDirectory: "/runtime",
    });
    const profile = await readFile(path.join(privateDirectory, "validation.sb"), "utf8");
    expect(invocation).toEqual({
      program: "/usr/bin/sandbox-exec",
      argv: ["-f", path.join(privateDirectory, "validation.sb"), "/trusted/tool", "run"],
    });
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain('(import "dyld-support.sb")');
    expect(profile).toContain('subpath "/trusted/work\\"tree"');
    expect(profile).toContain('(literal "/trusted/tool")');
    expect(profile).toContain('(subpath "/runtime")');
    expect(profile).not.toContain("(allow file-read*)\n");
    expect(profile).not.toContain('(allow file-write* (subpath "/"))');
  });
});
