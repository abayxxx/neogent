import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBranchProofVerifier,
  createLocalBranchInspectionRunner,
} from "../../server/integrations/bitbucket-branch-proof.ts";

const exec = promisify(execFile);
const temporaryPrefix = "neogent-proof-real-";
const gitExecutable = process.platform === "darwin" ? "/usr/bin/git" : "git";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(safeCleanup));
});

async function safeCleanup(root: string): Promise<void> {
  const canonicalTmp = await realpath(tmpdir());
  const canonicalParent = await realpath(path.dirname(root));
  if (canonicalParent !== canonicalTmp || !path.basename(root).startsWith(temporaryPrefix)) {
    throw new Error("Refusing to clean a path that was not created by this branch-proof test.");
  }
  await rm(root, { recursive: true, force: true });
}

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await exec(
    gitExecutable,
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "tag.gpgSign=false",
      "-c",
      "credential.helper=",
      "-c",
      "protocol.ext.allow=never",
      ...args,
    ],
    {
      cwd,
      env: {
        HOME: path.join(tmpdir(), "neogent-test-empty-home"),
        PATH: process.platform === "darwin" ? "/usr/bin:/bin" : (process.env.PATH ?? ""),
        TMPDIR: tmpdir(),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "Never",
      },
    },
  );
}

describe("real completed branch proof", () => {
  it("issues proof for a committed linked worktree without touching the active checkout", async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), temporaryPrefix));
    roots.push(root);
    const repository = path.join(root, "repository");
    const workspaceRoot = path.join(root, "worktrees");
    const worktreePath = path.join(workspaceRoot, "app-1");
    await mkdir(repository);
    await mkdir(workspaceRoot, { mode: 0o700 });
    await git(repository, ["init", "-b", "main"]);
    await git(repository, ["config", "user.name", "Test"]);
    await git(repository, ["config", "user.email", "test@example.test"]);
    await writeFile(path.join(repository, "README.md"), "one\n");
    await git(repository, ["add", "README.md"]);
    await git(repository, ["commit", "-m", "initial"]);
    await git(repository, ["remote", "add", "origin", "https://bitbucket.org/team/app.git"]);
    await git(repository, ["worktree", "add", "-b", "neogent/app-1", worktreePath, "HEAD"]);
    await writeFile(path.join(worktreePath, "fix.txt"), "fixed\n");
    await git(worktreePath, ["add", "fix.txt"]);
    await git(worktreePath, ["commit", "-m", "fix"]);

    const verifier = createBranchProofVerifier({
      load: async () => ({
        jobId: "job-1",
        issueKey: "APP-1",
        jobState: "awaiting_approval",
        workspace: "team",
        repository: "app",
        workspaceRoot,
        worktreePath,
        sourceBranch: "neogent/app-1",
      }),
      git: createLocalBranchInspectionRunner(),
    });

    await expect(verifier.issue("job-1")).resolves.toMatchObject({
      jobId: "job-1",
      sourceBranch: "neogent/app-1",
      effectiveRemote: "https://bitbucket.org/team/app.git",
    });
  });
});
