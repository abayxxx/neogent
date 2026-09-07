import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  cancelIssueWorkspace,
  createIssueWorkspace,
  resumeIssueWorkspace,
  runGit,
  WorkspaceError,
} from "../../server/workspaces/index.ts";

const run = promisify(execFile);
const temporaryRoots: string[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  return (await run("git", [...args], { cwd })).stdout;
}

async function fixture(name = "repository ; $(safe)") {
  const root = await mkdtemp(path.join(tmpdir(), "neogent-worktree-test-"));
  temporaryRoots.push(root);
  const repositoryRoot = path.join(root, "repositories");
  const repository = path.join(repositoryRoot, name);
  const workspaceRoot = path.join(root, "private-workspaces");
  await mkdir(repository, { recursive: true });
  await git(repository, ["init", "-b", "main"]);
  await git(repository, ["config", "user.email", "test@example.invalid"]);
  await git(repository, ["config", "user.name", "Test User"]);
  await writeFile(path.join(repository, "tracked.txt"), "original\n");
  await git(repository, ["add", "tracked.txt"]);
  await git(repository, ["commit", "-m", "initial"]);
  await git(repository, ["remote", "add", "origin", "https://bitbucket.org/acme/widgets.git"]);
  const mapping = {
    jiraProjectKey: "APP",
    jiraComponent: "Web UI",
    localRepository: repository,
    bitbucketWorkspace: "acme",
    bitbucketRepository: "widgets",
  } as const;
  const request = {
    issue: { key: "APP-7", projectKey: "APP", components: ["Web UI"] },
    mappings: [mapping],
    repositoryRoots: [repositoryRoot],
    workspaceRoot,
  } as const;
  return { root, repositoryRoot, repository, workspaceRoot, mapping, request };
}

async function activeSnapshot(repository: string) {
  return {
    head: (await git(repository, ["rev-parse", "HEAD"])).trim(),
    branch: (await git(repository, ["symbolic-ref", "HEAD"])).trim(),
    status: await git(repository, ["status", "--porcelain=v1", "-z"]),
    index: await readFile(path.join(repository, ".git", "index")),
    file: await readFile(path.join(repository, "tracked.txt")),
    mainRef: (await git(repository, ["rev-parse", "refs/heads/main"])).trim(),
  };
}

afterEach(async () => {
  for (const root of temporaryRoots.splice(0)) {
    await run("rm", ["-rf", root]);
  }
});

describe("isolated issue worktrees", () => {
  it("creates, captures exact approval artifacts, resumes, and cancels without changing the active checkout", async () => {
    const setup = await fixture();
    const before = await activeSnapshot(setup.repository);
    const created = await createIssueWorkspace(setup.request);

    expect((await stat(setup.workspaceRoot)).mode & 0o777).toBe(0o700);
    expect(created.repositoryPath).toBe(
      await (async () => (await run("realpath", [setup.repository])).stdout.trim())(),
    );
    expect(created.baseHead).toBe(before.head);
    expect(created.head).toBe(before.head);
    expect(created.status).toBe("");
    expect(created.diff).toBe("");
    expect(created.recovery.removeWorktree).toEqual([
      "git",
      "worktree",
      "remove",
      created.worktreePath,
    ]);
    expect(created.recovery.deleteBranch).toEqual(["git", "branch", "-d", created.branch]);
    expect(await activeSnapshot(setup.repository)).toEqual(before);

    await writeFile(path.join(created.worktreePath, "tracked.txt"), "changed\n");
    await writeFile(path.join(created.worktreePath, "new ; file.txt"), "new content\n");
    const expectedStatus = await git(created.worktreePath, ["status", "--porcelain=v1", "-z"]);
    const expectedTrackedDiff = await git(created.worktreePath, [
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-color",
      "HEAD",
      "--",
    ]);
    const resumed = await resumeIssueWorkspace(setup.request);
    expect(resumed.status).toBe(expectedStatus);
    expect(resumed.diff).toContain(expectedTrackedDiff);
    expect(resumed.diff).toContain("new file mode 100644");
    expect(resumed.diff).toContain("+new content");
    expect(resumed.head).toBe(before.head);

    const cancelled = await cancelIssueWorkspace(setup.request);
    expect(cancelled.disposition).toBe("preserved");
    expect(cancelled.diff).toBe(resumed.diff);
    expect(await stat(created.worktreePath)).toBeDefined();
    expect(await activeSnapshot(setup.repository)).toEqual(before);
  }, 45_000);

  it("keeps metacharacters inert and disables a hostile post-checkout hook", async () => {
    const setup = await fixture("repo with spaces ; touch PWNED");
    const hookMarker = path.join(setup.root, "hook-ran");
    const hooks = path.join(setup.repository, ".git", "hooks");
    await writeFile(path.join(hooks, "post-checkout"), `#!/bin/sh\ntouch "${hookMarker}"\n`, {
      mode: 0o755,
    });
    const hostile = {
      ...setup.request,
      issue: { ...setup.request.issue, key: "APP-7; touch PWNED $(whoami)" },
    };
    const result = await createIssueWorkspace(hostile);

    expect(result.branch).toMatch(/^neogent\/[a-z0-9-]+-[a-f0-9]{12}$/);
    await expect(stat(hookMarker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(setup.repository, "PWNED"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects executable filter and diff drivers before they can run", async () => {
    const filterSetup = await fixture("filter-driver");
    const filterMarker = path.join(filterSetup.root, "filter-ran");
    await writeFile(path.join(filterSetup.repository, ".gitattributes"), "*.txt filter=evil\n");
    await git(filterSetup.repository, ["add", ".gitattributes"]);
    await git(filterSetup.repository, ["commit", "-m", "add attributes"]);
    await git(filterSetup.repository, [
      "config",
      "filter.evil.clean",
      `sh -c 'touch ${filterMarker}; cat'`,
    ]);

    await expect(
      runGit(filterSetup.repository, ["status", "--porcelain=v1", "-z"]),
    ).rejects.toMatchObject({ code: "unsafe_repository_config" });
    await expect(createIssueWorkspace(filterSetup.request)).rejects.toMatchObject({
      code: "unsafe_repository_config",
    });
    await expect(stat(filterMarker)).rejects.toMatchObject({ code: "ENOENT" });

    const diffSetup = await fixture("diff-driver");
    const created = await createIssueWorkspace(diffSetup.request);
    const diffMarker = path.join(diffSetup.root, "diff-ran");
    await writeFile(path.join(created.worktreePath, ".gitattributes"), "*.txt diff=evil\n");
    await writeFile(path.join(created.worktreePath, "tracked.txt"), "changed\n");
    await git(diffSetup.repository, [
      "config",
      "diff.evil.textconv",
      `sh -c 'touch ${diffMarker}; cat "$1"' --`,
    ]);

    await expect(resumeIssueWorkspace(diffSetup.request)).rejects.toMatchObject({
      code: "unsafe_repository_config",
    });
    await expect(stat(diffMarker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    [
      "dirty checkout",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        writeFile(path.join(setup.repository, "tracked.txt"), "dirty\n"),
    ],
    [
      "detached HEAD",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, ["checkout", "--detach"]),
    ],
    [
      "missing remote",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, ["remote", "remove", "origin"]),
    ],
    [
      "mismatched remote",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, [
          "remote",
          "set-url",
          "origin",
          "https://bitbucket.org/evil/widgets.git",
        ]),
    ],
    [
      "unsafe remote helper",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, ["remote", "set-url", "origin", "ext::sh -c pwned"]),
    ],
    [
      "unsafe filter",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, ["config", "filter.evil.smudge", "touch PWNED"]),
    ],
    [
      "URL rewrite",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, [
          "config",
          "url.https://evil.invalid/.insteadOf",
          "https://bitbucket.org/",
        ]),
    ],
    [
      "push URL rewrite",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, [
          "config",
          "url.https://evil.invalid/.pushInsteadOf",
          "https://bitbucket.org/",
        ]),
    ],
    [
      "explicit push URL redirect",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, [
          "config",
          "remote.origin.pushurl",
          "https://bitbucket.org/acme/widgets.git",
        ]),
    ],
    [
      "proxy",
      async (setup: Awaited<ReturnType<typeof fixture>>) =>
        git(setup.repository, ["config", "http.proxy", "http://evil.invalid/"]),
    ],
  ])("rejects %s before creating a branch or worktree", async (_label, arrange) => {
    const setup = await fixture();
    await arrange(setup);
    await expect(createIssueWorkspace(setup.request)).rejects.toBeInstanceOf(WorkspaceError);
    expect(await git(setup.repository, ["branch", "--list", "neogent/*"])).toBe("");
  });

  it("rejects unmapped, out-of-root, nested-root ambiguity, and symlink escapes before Git writes", async () => {
    const setup = await fixture();
    const outside = await fixture("outside");
    const symlinkPath = path.join(setup.repositoryRoot, "escaped-link");
    await symlink(outside.repository, symlinkPath);
    const cases = [
      { ...setup.request, issue: { ...setup.request.issue, projectKey: "NONE" } },
      { ...setup.request, mappings: [{ ...setup.mapping, localRepository: outside.repository }] },
      { ...setup.request, repositoryRoots: [setup.root, setup.repositoryRoot] },
      { ...setup.request, mappings: [{ ...setup.mapping, localRepository: symlinkPath }] },
    ];
    for (const request of cases) {
      await expect(createIssueWorkspace(request)).rejects.toBeInstanceOf(WorkspaceError);
    }
    expect(await git(setup.repository, ["branch", "--list", "neogent/*"])).toBe("");
    expect(await git(outside.repository, ["branch", "--list", "neogent/*"])).toBe("");
  });

  it("rejects an existing worktree and resume rejects incomplete artifacts", async () => {
    const setup = await fixture();
    const created = await createIssueWorkspace(setup.request);
    await expect(createIssueWorkspace(setup.request)).rejects.toBeInstanceOf(WorkspaceError);
    await run("git", ["worktree", "remove", created.worktreePath], { cwd: setup.repository });
    await expect(resumeIssueWorkspace(setup.request)).rejects.toBeInstanceOf(WorkspaceError);
  });

  it("rejects an existing deterministic branch and a workspace root inside repository storage", async () => {
    const branchSetup = await fixture();
    await git(branchSetup.repository, ["branch", "neogent/app-7-7f227a386798"]);
    await expect(createIssueWorkspace(branchSetup.request)).rejects.toMatchObject({
      code: "branch_exists",
    });

    const rootSetup = await fixture();
    await expect(
      createIssueWorkspace({
        ...rootSetup.request,
        workspaceRoot: path.join(rootSetup.repositoryRoot, "worktrees"),
      }),
    ).rejects.toMatchObject({ code: "unsafe_workspace_root" });
    await expect(stat(path.join(rootSetup.repositoryRoot, "worktrees"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await git(rootSetup.repository, ["branch", "--list", "neogent/*"])).toBe("");
  });

  it("rejects symlinked and unsafe-parent workspace roots without mutating them", async () => {
    const symlinkSetup = await fixture("symlinked-workspace-root");
    const symlinkTarget = path.join(symlinkSetup.root, "workspace-target");
    await mkdir(symlinkTarget, { mode: 0o700 });
    await symlink(symlinkTarget, symlinkSetup.workspaceRoot);
    await expect(createIssueWorkspace(symlinkSetup.request)).rejects.toMatchObject({
      code: "unsafe_workspace_root",
    });
    expect((await stat(symlinkTarget)).mode & 0o777).toBe(0o700);
    expect(await git(symlinkSetup.repository, ["branch", "--list", "neogent/*"])).toBe("");

    const parentSetup = await fixture("unsafe-workspace-parent");
    const unsafeParent = path.join(parentSetup.root, "shared-parent");
    const childRoot = path.join(unsafeParent, "workspaces");
    await mkdir(unsafeParent, { mode: 0o700 });
    await chmod(unsafeParent, 0o777);
    await expect(
      createIssueWorkspace({ ...parentSetup.request, workspaceRoot: childRoot }),
    ).rejects.toMatchObject({ code: "unsafe_workspace_root" });
    expect((await stat(unsafeParent)).mode & 0o777).toBe(0o777);
    await expect(stat(childRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(parentSetup.repository, ["branch", "--list", "neogent/*"])).toBe("");

    const existingSetup = await fixture("unsafe-existing-workspace-parent");
    const existingParent = path.join(existingSetup.root, "unsafe-existing-parent");
    const existingRoot = path.join(existingParent, "workspaces");
    await mkdir(existingRoot, { recursive: true, mode: 0o700 });
    await chmod(existingParent, 0o777);
    await expect(
      createIssueWorkspace({ ...existingSetup.request, workspaceRoot: existingRoot }),
    ).rejects.toMatchObject({ code: "unsafe_workspace_root" });
    expect((await stat(existingParent)).mode & 0o777).toBe(0o777);
    expect((await stat(existingRoot)).mode & 0o777).toBe(0o700);
    expect(await git(existingSetup.repository, ["branch", "--list", "neogent/*"])).toBe("");
  });

  it("rejects an artifact when HEAD changes between its serial capture boundaries", async () => {
    const setup = await fixture("head-coherence");
    const created = await createIssueWorkspace(setup.request);
    const shimDirectory = path.join(setup.root, "git-shim");
    const counterPath = path.join(setup.root, "head-count");
    const realGit = (await run("which", ["git"])).stdout.trim();
    await mkdir(shimDirectory, { mode: 0o700 });
    await writeFile(
      path.join(shimDirectory, "git"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const child = require("node:child_process");
const args = process.argv.slice(2);
if (process.cwd() === ${JSON.stringify(created.worktreePath)} && args.at(-2) === "rev-parse" && args.at(-1) === "HEAD") {
  let count = 0;
  try { count = Number(fs.readFileSync(${JSON.stringify(counterPath)}, "utf8")); } catch {}
  count += 1;
  fs.writeFileSync(${JSON.stringify(counterPath)}, String(count));
  if (count === 2) { process.stdout.write("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n"); process.exit(0); }
}
const result = child.spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
      { mode: 0o700 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${shimDirectory}:${originalPath ?? "/usr/bin:/bin"}`;
    try {
      await expect(resumeIssueWorkspace(setup.request)).rejects.toMatchObject({
        code: "workspace_changed",
      });
    } finally {
      process.env.PATH = originalPath;
    }
  }, 45_000);

  it("rejects oversized approval artifacts while preserving the isolated worktree", async () => {
    const setup = await fixture("bounded-artifact");
    const before = await activeSnapshot(setup.repository);
    const created = await createIssueWorkspace(setup.request);
    await writeFile(
      path.join(created.worktreePath, "large-untracked.txt"),
      "x".repeat(5 * 1024 * 1024),
    );

    await expect(resumeIssueWorkspace(setup.request)).rejects.toMatchObject({
      code: "artifact_too_large",
    });
    expect(await stat(created.worktreePath)).toBeDefined();
    expect(await activeSnapshot(setup.repository)).toEqual(before);
  }, 45_000);
});
