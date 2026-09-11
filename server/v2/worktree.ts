import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getNeogentStorageDir } from "./storage.ts";

const exec = promisify(execFile);

export interface WorktreeRecoveryInfo {
  readonly issueKey: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly createdAt: string;
  readonly patchPreview?: string;
  readonly removeWorktree: readonly string[];
  readonly deleteBranch: readonly string[];
}

export class WorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeError";
  }
}

export function makeIssueBranch(issueKey: string): string {
  const safe = issueKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = createHash("sha256").update(issueKey).digest("hex").slice(0, 8);
  return `neogent/${safe}-${hash}`;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await exec("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_PAGER: "cat",
        LANG: "C",
        LC_ALL: "C",
      },
    });
    return stdout.trim();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WorktreeError(`Git command failed [git ${args.join(" ")}]: ${message}`);
  }
}

export async function branchExists(gitRoot: string, branch: string): Promise<boolean> {
  try {
    const out = await runGit(gitRoot, ["branch", "--list", branch]);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

export async function createIsolatedWorktree(
  gitRoot: string,
  issueKey: string,
): Promise<{ branch: string; worktreePath: string }> {
  // 1. Verify checkout is clean
  const status = await runGit(gitRoot, ["status", "--porcelain=v1"]);
  const statusLines = status
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.endsWith(".neogent/") && !l.endsWith(".neogent"));
  if (statusLines.length > 0) {
    throw new WorktreeError("Active checkout is dirty. Clean working directory required.");
  }

  const branch = makeIssueBranch(issueKey);
  const worktreeDirName = branch.replace(/\//g, "-");
  const storageDir = getNeogentStorageDir(gitRoot);
  const worktreePath = path.join(storageDir, "worktrees", worktreeDirName);

  // Prune any stale worktree metadata
  try {
    await runGit(gitRoot, ["worktree", "remove", "--force", worktreePath]);
  } catch {
    // Ignore
  }
  try {
    await rm(worktreePath, { recursive: true, force: true });
  } catch {
    // Ignore
  }
  try {
    await runGit(gitRoot, ["worktree", "prune"]);
  } catch {
    // Ignore
  }

  await mkdir(path.dirname(worktreePath), { recursive: true, mode: 0o700 });

  // 2. Create worktree (reuse branch if it already exists, or create new)
  const exists = await branchExists(gitRoot, branch);
  if (exists) {
    await runGit(gitRoot, ["worktree", "add", worktreePath, branch]);
  } else {
    await runGit(gitRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  }

  return { branch, worktreePath };
}

export async function captureWorktreeDiff(worktreePath: string): Promise<string> {
  try {
    await runGit(worktreePath, ["add", "-N", "."]);
    return await runGit(worktreePath, ["diff", "HEAD"]);
  } catch {
    return "";
  }
}

export function recoveryFilePath(gitRoot: string): string {
  return path.join(getNeogentStorageDir(gitRoot), "recovery.json");
}

export function legacyRecoveryFilePath(gitRoot: string): string {
  return path.join(gitRoot, ".neogent", "recovery.json");
}

export async function saveWorktreeRecovery(
  gitRoot: string,
  info: WorktreeRecoveryInfo,
): Promise<void> {
  const recoveryPath = recoveryFilePath(gitRoot);
  await mkdir(path.dirname(recoveryPath), { recursive: true, mode: 0o700 });
  await writeFile(recoveryPath, JSON.stringify(info, null, 2), {
    mode: 0o600,
    encoding: "utf8",
  });
}

export async function loadWorktreeRecovery(gitRoot: string): Promise<WorktreeRecoveryInfo | null> {
  const recoveryPath = recoveryFilePath(gitRoot);
  const legacyPath = legacyRecoveryFilePath(gitRoot);

  try {
    const content = await readFile(recoveryPath, "utf8");
    return JSON.parse(content) as WorktreeRecoveryInfo;
  } catch {
    try {
      const content = await readFile(legacyPath, "utf8");
      return JSON.parse(content) as WorktreeRecoveryInfo;
    } catch {
      return null;
    }
  }
}

export async function clearWorktreeRecovery(gitRoot: string): Promise<void> {
  try {
    await rm(recoveryFilePath(gitRoot), { force: true });
  } catch {
    // Ignore
  }
  try {
    await rm(legacyRecoveryFilePath(gitRoot), { force: true });
  } catch {
    // Ignore
  }
}

export async function cleanupWorktreeSession(
  gitRoot: string,
  worktreePath?: string,
): Promise<void> {
  if (worktreePath) {
    try {
      await runGit(gitRoot, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      // Ignore
    }
    try {
      await rm(worktreePath, { recursive: true, force: true });
    } catch {
      // Ignore
    }
    try {
      await runGit(gitRoot, ["worktree", "prune"]);
    } catch {
      // Ignore
    }
  }
  await clearWorktreeRecovery(gitRoot);
}
