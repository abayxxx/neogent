import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  captureWorktreeDiff,
  clearWorktreeRecovery,
  createIsolatedWorktree,
  loadWorktreeRecovery,
  makeIssueBranch,
  saveWorktreeRecovery,
} from "../../../server/v2/worktree.ts";

const exec = promisify(execFile);

describe("v2 Isolated Worktree Session", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-worktree-test-"));
    await exec("git", ["init", "-b", "main"], { cwd: tempDir });
    await exec("git", ["config", "user.name", "Worktree Test"], { cwd: tempDir });
    await exec("git", ["config", "user.email", "worktree@neogent.dev"], { cwd: tempDir });
    await writeFile(path.join(tempDir, "base.txt"), "hello world\n");
    await exec("git", ["add", "base.txt"], { cwd: tempDir });
    await exec("git", ["commit", "-m", "initial commit"], { cwd: tempDir });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("generates deterministic branch name from issue key", () => {
    const branch1 = makeIssueBranch("PROJ-123");
    const branch2 = makeIssueBranch("PROJ-123");
    expect(branch1).toBe(branch2);
    expect(branch1).toMatch(/^neogent\/proj-123-[a-f0-9]{8}$/);
  });

  it("creates isolated worktree and branch on clean checkout", async () => {
    const { branch, worktreePath } = await createIsolatedWorktree(tempDir, "PROJ-123");
    expect(branch).toMatch(/^neogent\/proj-123/);
    expect(worktreePath).toContain("neogent");

    // Check active branch in worktree vs main repo
    const { stdout: worktreeBranch } = await exec("git", ["symbolic-ref", "--short", "HEAD"], {
      cwd: worktreePath,
    });
    expect(worktreeBranch.trim()).toBe(branch);

    const { stdout: mainBranch } = await exec("git", ["symbolic-ref", "--short", "HEAD"], {
      cwd: tempDir,
    });
    expect(mainBranch.trim()).toBe("main");

    // Test recreating worktree when worktree dir was deleted but branch remains
    await rm(worktreePath, { recursive: true, force: true });
    const recreated = await createIsolatedWorktree(tempDir, "PROJ-123");
    expect(recreated.branch).toBe(branch);
  }, 20_000);

  it("fails closed when working directory is dirty", async () => {
    await writeFile(path.join(tempDir, "uncommitted.txt"), "dirty");
    await expect(createIsolatedWorktree(tempDir, "PROJ-123")).rejects.toThrow(
      /Active checkout is dirty/,
    );
  }, 20_000);

  it("captures diff within isolated worktree", async () => {
    const { worktreePath } = await createIsolatedWorktree(tempDir, "PROJ-456");
    await writeFile(path.join(worktreePath, "base.txt"), "hello world updated\n");

    const diff = await captureWorktreeDiff(worktreePath);
    expect(diff).toContain("-hello world");
    expect(diff).toContain("+hello world updated");
  }, 20_000);

  it("persists and loads recovery metadata atomically", async () => {
    const recoveryInfo = {
      issueKey: "PROJ-789",
      branch: "neogent/proj-789-12345678",
      worktreePath: path.join(tempDir, ".neogent", "worktrees", "neogent-proj-789-12345678"),
      createdAt: new Date().toISOString(),
      patchPreview: "+ new change",
      removeWorktree: ["git", "worktree", "remove", "path"],
      deleteBranch: ["git", "branch", "-d", "branch"],
    };

    await saveWorktreeRecovery(tempDir, recoveryInfo);
    const loaded = await loadWorktreeRecovery(tempDir);
    expect(loaded).toEqual(recoveryInfo);

    await clearWorktreeRecovery(tempDir);
    expect(await loadWorktreeRecovery(tempDir)).toBeNull();
  });
});
