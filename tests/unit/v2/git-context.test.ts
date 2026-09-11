import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNoUnsafeGitConfig,
  ensureGitExclude,
  GitContextError,
  parseBitbucketRemoteUrl,
  resolveGitContext,
} from "../../../server/v2/git-context.ts";

const exec = promisify(execFile);

describe("v2 Git Context", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-git-context-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function initGitRepo(dir: string, branch = "main"): Promise<void> {
    await exec("git", ["init", "-b", branch], { cwd: dir });
    await exec("git", ["config", "user.name", "Neogent Test"], { cwd: dir });
    await exec("git", ["config", "user.email", "test@neogent.dev"], { cwd: dir });
    await exec("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: dir });
  }

  it("parses Bitbucket remote URLs correctly", () => {
    const sshRemote = parseBitbucketRemoteUrl("git@bitbucket.org:myworkspace/myrepo.git", "origin");
    expect(sshRemote).toEqual({
      remoteName: "origin",
      url: "git@bitbucket.org:myworkspace/myrepo.git",
      workspace: "myworkspace",
      slug: "myrepo",
    });

    const httpsRemote = parseBitbucketRemoteUrl(
      "https://user@bitbucket.org/team-alpha/service-api",
      "upstream",
    );
    expect(httpsRemote).toEqual({
      remoteName: "upstream",
      url: "https://user@bitbucket.org/team-alpha/service-api",
      workspace: "team-alpha",
      slug: "service-api",
    });

    const invalid = parseBitbucketRemoteUrl("https://github.com/myworkspace/myrepo.git");
    expect(invalid).toBeUndefined();
  });

  it("resolves clean repository context and branch", async () => {
    await initGitRepo(tempDir, "feature/v2-foundation");
    await exec(
      "git",
      ["remote", "add", "origin", "git@bitbucket.org:workspace-xyz/backend-svc.git"],
      { cwd: tempDir },
    );

    const { realpath } = await import("node:fs/promises");
    const canonicalTempDir = await realpath(tempDir);
    const context = await resolveGitContext(tempDir);
    expect(context.gitRoot).toBe(canonicalTempDir);
    expect(context.branch).toBe("feature/v2-foundation");
    expect(context.isClean).toBe(true);
    expect(context.dirtySummary).toBeUndefined();
    expect(context.bitbucketRemote).toEqual({
      remoteName: "origin",
      url: "git@bitbucket.org:workspace-xyz/backend-svc.git",
      workspace: "workspace-xyz",
      slug: "backend-svc",
    });
  }, 20_000);

  it("detects dirty checkout when uncommitted files exist", async () => {
    await initGitRepo(tempDir, "main");
    await exec("git", ["status"], { cwd: tempDir });

    // Create untracked file
    const fs = await import("node:fs/promises");
    await fs.writeFile(path.join(tempDir, "dirty.txt"), "uncommitted");

    const context = await resolveGitContext(tempDir);
    expect(context.isClean).toBe(false);
    expect(context.dirtySummary).toContain("dirty.txt");
  }, 20_000);

  it("fails closed on non-git directory", async () => {
    await expect(resolveGitContext(tempDir)).rejects.toThrow(GitContextError);
  }, 20_000);

  it("fails closed on detached HEAD", async () => {
    await initGitRepo(tempDir, "main");
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: tempDir });
    const headCommit = stdout.trim();
    await exec("git", ["checkout", headCommit], { cwd: tempDir });

    await expect(resolveGitContext(tempDir)).rejects.toThrow(/Detached HEAD is not supported/);
  }, 20_000);

  it("fails closed when repository has unsafe git config", async () => {
    await initGitRepo(tempDir, "main");
    await exec("git", ["config", "--local", "diff.external", "/bin/sh"], { cwd: tempDir });

    await expect(assertNoUnsafeGitConfig(tempDir)).rejects.toThrow(
      /Repository has unsafe Git configuration/,
    );
    await expect(resolveGitContext(tempDir)).rejects.toThrow(
      /Repository has unsafe Git configuration/,
    );
  }, 20_000);

  it("ensures .git/info/exclude ignores .neogent/", async () => {
    await initGitRepo(tempDir, "main");
    await ensureGitExclude(tempDir);
    const { readFile } = await import("node:fs/promises");
    const content = await readFile(path.join(tempDir, ".git", "info", "exclude"), "utf8");
    expect(content).toContain(".neogent/");
  });
});
