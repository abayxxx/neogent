import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const BITBUCKET_REMOTE_REGEX =
  /^(?:git@bitbucket\.org:|https?:\/\/(?:[^@/]+@)?bitbucket\.org\/|ssh:\/\/(?:[^@/]+@)?bitbucket\.org(?::\d+)?\/)(?<workspace>[^/]+)\/(?<slug>[^/]+?)(?:\.git)?\/?$/i;

const UNSAFE_CONFIG_KEYS = [
  /^url\..*\.(?:push)?insteadof$/i,
  /^include(if)?\./i,
  /^filter\./i,
  /^diff\.external$/i,
  /^diff\..*\.(?:command|textconv)$/i,
  /^credential\./i,
  /^remote\..*\.(?:proxy|pushurl|vcs)$/i,
  /^(?:http\.proxy|https\.proxy|core\.(?:gitproxy|sshcommand|fsmonitor))$/i,
];

export interface BitbucketRemote {
  readonly remoteName: string;
  readonly url: string;
  readonly workspace: string;
  readonly slug: string;
}

export interface ResolvedGitContext {
  readonly gitRoot: string;
  readonly canonicalPath: string;
  readonly branch: string;
  readonly isClean: boolean;
  readonly dirtySummary?: string;
  readonly bitbucketRemote?: BitbucketRemote;
}

export class GitContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitContextError";
  }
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
    throw new GitContextError(`Git command failed [git ${args.join(" ")}]: ${message}`);
  }
}

export function parseBitbucketRemoteUrl(
  url: string,
  remoteName = "origin",
): BitbucketRemote | undefined {
  const trimmed = url.trim();
  const match = BITBUCKET_REMOTE_REGEX.exec(trimmed);
  if (!match?.groups) return undefined;
  const { workspace, slug } = match.groups;
  return {
    remoteName,
    url: trimmed,
    workspace: workspace.toLowerCase(),
    slug: slug.toLowerCase(),
  };
}

export async function assertNoUnsafeGitConfig(gitRoot: string): Promise<void> {
  try {
    const rawKeys = await runGit(gitRoot, ["config", "--local", "--name-only", "--null", "--list"]);
    const keys = rawKeys.split("\0").filter(Boolean);
    for (const key of keys) {
      if (UNSAFE_CONFIG_KEYS.some((pattern) => pattern.test(key))) {
        throw new GitContextError(
          `Repository has unsafe Git configuration: '${key}'. Refusing to proceed.`,
        );
      }
    }
  } catch (error) {
    if (error instanceof GitContextError) throw error;
    // If repo has no local config, git config exits with code 1, which is fine
  }
}

export async function ensureGitExclude(gitRoot: string): Promise<void> {
  try {
    const { readFile, writeFile, mkdir } = await import("node:fs/promises");
    const excludeDir = path.join(gitRoot, ".git", "info");
    const excludePath = path.join(excludeDir, "exclude");
    let content = "";
    try {
      content = await readFile(excludePath, "utf8");
    } catch {
      await mkdir(excludeDir, { recursive: true });
    }
    if (!content.includes(".neogent")) {
      const updated = `${content.trimEnd()}\n.neogent/\n`;
      await writeFile(excludePath, updated, "utf8");
    }
  } catch {
    // Ignore error if not writable
  }
}

export async function resolveGitContext(
  candidatePath: string = process.cwd(),
): Promise<ResolvedGitContext> {
  const canonicalCandidate = await realpath(path.resolve(candidatePath)).catch(() => {
    throw new GitContextError(`Path does not exist or cannot be resolved: ${candidatePath}`);
  });

  // 1. Resolve Git Root
  let gitRootRaw: string;
  try {
    gitRootRaw = await runGit(canonicalCandidate, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new GitContextError(`Not a git repository: ${canonicalCandidate}`);
  }

  const gitRoot = await realpath(gitRootRaw);
  await assertNoUnsafeGitConfig(gitRoot);
  await ensureGitExclude(gitRoot);

  // 2. Active branch
  let branch: string;
  try {
    branch = await runGit(gitRoot, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    throw new GitContextError("Detached HEAD is not supported. An active branch is required.");
  }
  if (!branch) {
    throw new GitContextError("Unable to determine active Git branch.");
  }

  // 3. Checkout status (clean vs dirty, ignoring internal .neogent metadata)
  const porcelain = await runGit(gitRoot, ["status", "--porcelain=v1"]);
  const statusLines = porcelain
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.endsWith(".neogent/") && !l.endsWith(".neogent"));
  const isClean = statusLines.length === 0;
  const dirtySummary = isClean ? undefined : statusLines.join("\n");

  // 4. Remote inspection (origin or Bitbucket)
  let bitbucketRemote: BitbucketRemote | undefined;
  try {
    const remotesRaw = await runGit(gitRoot, ["remote", "-v"]);
    const lines = remotesRaw.split("\n").filter(Boolean);
    const parsedRemotes: BitbucketRemote[] = [];

    for (const line of lines) {
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        const [remoteName, url] = parts;
        const parsed = parseBitbucketRemoteUrl(url, remoteName);
        if (parsed && !parsedRemotes.some((r) => r.remoteName === remoteName)) {
          parsedRemotes.push(parsed);
        }
      }
    }

    const origin = parsedRemotes.find((r) => r.remoteName === "origin");
    bitbucketRemote = origin ?? parsedRemotes[0];
  } catch {
    // Repository might have no remotes configured
  }

  return {
    gitRoot,
    canonicalPath: canonicalCandidate,
    branch,
    isClean,
    dirtySummary,
    bitbucketRemote,
  };
}
