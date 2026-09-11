import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const NEOGENT_BIN = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../bin/neogent.mjs",
);

describe("v2 Real-process TUI", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-proc-tui-"));
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    await exec("git", ["init", "-b", "main"], { cwd: tempDir });
    await exec("git", ["config", "user.name", "Proc Test"], { cwd: tempDir });
    await exec("git", ["config", "user.email", "proc@neogent.dev"], { cwd: tempDir });
    await exec("git", ["commit", "--allow-empty", "-m", "init"], { cwd: tempDir });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("launches executable, handles commands via stdin, and exits 0", async () => {
    const child = spawn(process.execPath, [NEOGENT_BIN], {
      cwd: tempDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CI: "1",
      },
    });

    let stdout = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stdin.write("/help\n");
    child.stdin.write("/binding set PROJ\n");
    child.stdin.write("/status\n");
    child.stdin.write("/exit\n");
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
    });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("NEOGENT v2 — TUI");
    expect(stdout).toContain("Available commands:");
    expect(stdout).toContain("Explicit Jira project binding saved");
    expect(stdout).toContain("Jira Bound: PROJ");
    expect(stdout).toContain("Exiting Neogent.");
  });
});
