import { describe, expect, it, vi } from "vitest";
import { createRestrictedGitPushRunner } from "../../../server/integrations/bitbucket-git-push.ts";

describe("restricted Git push runner", () => {
  it("rejects a pre-cancelled invocation without spawning", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      createRestrictedGitPushRunner().run("git", ["--version"], {
        cwd: process.cwd(),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("returns bounded redacted output and a nonzero exit code without throwing", async () => {
    const runner = createRestrictedGitPushRunner();
    const token = ["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
    const output = await runner.run(
      "git",
      ["-c", `alias.neogent-output=!printf '${token}'`, "neogent-output"],
      { cwd: process.cwd() },
    );
    expect(output.exitCode).toBe(0);
    expect(output.stdout).toContain("[REDACTED]");
    expect(output.stdout).not.toContain(token);

    await expect(
      runner.run("git", ["neogent-command-does-not-exist"], { cwd: process.cwd() }),
    ).resolves.toMatchObject({ exitCode: 1 });

    const capped = await runner.run(
      "git",
      ["-c", "alias.neogent-large=!head -c 100000 /dev/zero", "neogent-large"],
      { cwd: process.cwd() },
    );
    expect(Buffer.byteLength(capped.stdout)).toBeLessThanOrEqual(64 * 1024);
  });

  it("surfaces a spawn error for a missing working directory", async () => {
    await expect(
      createRestrictedGitPushRunner().run("git", ["--version"], {
        cwd: "/definitely/missing/neogent-directory",
      }),
    ).rejects.toThrow();
  });

  it("kills the detached process group on explicit cancellation", async () => {
    const controller = new AbortController();
    const operation = createRestrictedGitPushRunner().run(
      "git",
      ["-c", "alias.neogent-hang=!sleep 30 & wait", "neogent-hang"],
      { cwd: process.cwd(), signal: controller.signal, timeoutMs: 30_000 },
    );
    setImmediate(() => controller.abort());
    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
  });

  it("kills the detached process group on timeout", async () => {
    const runner = createRestrictedGitPushRunner();
    const startedAt = Date.now();
    await expect(
      runner.run("git", ["-c", "alias.neogent-hang=!sleep 30 & wait", "neogent-hang"], {
        cwd: process.cwd(),
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("falls back to killing the child when process-group termination races", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw new Error("simulated process-group race");
    });
    try {
      await expect(
        createRestrictedGitPushRunner().run(
          "git",
          ["-c", "alias.neogent-hang=!exec sleep 30", "neogent-hang"],
          { cwd: process.cwd(), timeoutMs: 100 },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      kill.mockRestore();
    }
  });
});
