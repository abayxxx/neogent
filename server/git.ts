import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  Commit,
  FileChange,
  Identity,
  RepoReport,
  RepoScan,
  WorkItem,
} from "../shared/types.ts";

const exec = promisify(execFile);

/** Field and record separators - chosen because git subjects/bodies never contain them. */
const FS = "\x1f";
const RS = "\x1e";

const MAX_DIFF_CHARS_PER_ITEM = 3000;
const MAX_DIFF_CHARS_TOTAL = 40000;

/**
 * Runs git with an argument array - never a shell string, so repo paths and
 * branch names containing spaces or shell metacharacters are inert.
 */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export async function findRepos(
  roots: string[],
  depth: number,
  exclude: string[],
): Promise<string[]> {
  const found: string[] = [];
  const skip = new Set(exclude);

  async function walk(dir: string, level: number): Promise<void> {
    if (level > depth) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory - not an error worth surfacing
    }
    if (entries.some((e) => e.name === ".git")) {
      if (!skip.has(path.basename(dir))) found.push(dir);
      return; // do not descend into a repo looking for nested repos
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules")
        continue;
      await walk(path.join(dir, entry.name), level + 1);
    }
  }

  for (const root of roots) {
    try {
      if ((await stat(root)).isDirectory()) await walk(root, 0);
    } catch {
      // root does not exist - reported to the user by the caller
    }
  }
  return [...new Set(found)].sort();
}

/**
 * Every author email seen across the given repos, plus each repo's configured
 * `user.email`. The user picks which of these are theirs - matching on name
 * would silently drop commits, since one person commonly has several display
 * names for the same address.
 */
export async function collectIdentities(repos: string[], since: string): Promise<Identity[]> {
  const byEmail = new Map<string, Identity>();

  const record = (email: string, name: string, commits: number, isGitConfig: boolean) => {
    const key = email.trim().toLowerCase();
    if (!key) return;
    const existing = byEmail.get(key) ?? { email: key, names: [], commits: 0, isGitConfig: false };
    if (name && !existing.names.includes(name)) existing.names.push(name);
    existing.commits += commits;
    existing.isGitConfig ||= isGitConfig;
    byEmail.set(key, existing);
  };

  await Promise.all(
    repos.map(async (repo) => {
      try {
        const configured = (await git(repo, ["config", "user.email"])).trim();
        if (configured) record(configured, "", 0, true);
      } catch {
        // repo has no local user.email - falls back to the global one, fine
      }
      try {
        const log = await git(repo, ["log", `--since=${since}`, `--pretty=format:%an${FS}%ae`]);
        for (const line of log.split("\n")) {
          if (!line.includes(FS)) continue;
          const [name, email] = line.split(FS);
          record(email ?? "", name ?? "", 1, false);
        }
      } catch {
        // empty repo or no commits in range
      }
    }),
  );

  return [...byEmail.values()].sort((a, b) => b.commits - a.commits);
}

/**
 * `--branches --remotes` walks every ref in the repository rather than just
 * HEAD. Preferred over `--all`, which would also drag in tags and the stash.
 */
function refArgs(allBranches: boolean): string[] {
  return allBranches ? ["--branches", "--remotes"] : [];
}

function authorArgs(emails: string[]): string[] {
  // Repeated --author is OR-ed by git, and matches as a regex against
  // "Name <email>" - so listing emails covers every display name behind them.
  return emails.map((email) => `--author=${escapeRegex(email)}`);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function countCommits(
  repo: string,
  since: string,
  until: string,
  allBranches: boolean,
  emails?: string[],
): Promise<number> {
  const args = [
    "log",
    ...refArgs(allBranches),
    "--no-merges",
    `--since=${since}`,
    `--until=${until}`,
    "--pretty=format:%H",
  ];
  if (emails) args.push(...authorArgs(emails));
  const out = (await git(repo, args)).trim();
  return out ? out.split("\n").length : 0;
}

async function readCommits(
  repo: string,
  emails: string[],
  since: string,
  until: string,
  allBranches: boolean,
): Promise<Commit[]> {
  const raw = await git(repo, [
    "log",
    ...refArgs(allBranches),
    "--no-merges",
    `--since=${since}`,
    `--until=${until}`,
    ...authorArgs(emails),
    `--pretty=format:${RS}${FS}%H${FS}%aI${FS}%s${FS}%b${FS}`,
    "--numstat",
  ]);

  const commits: Commit[] = [];
  for (const chunk of raw.split(RS)) {
    if (!chunk.trim()) continue;
    const [, sha, date, subject, body, numstat] = chunk.split(FS);
    if (!sha) continue;
    commits.push({
      sha,
      date: date ?? "",
      subject: (subject ?? "").trim(),
      body: (body ?? "").trim(),
      files: parseNumstat(numstat ?? ""),
    });
  }
  return commits;
}

function parseNumstat(block: string): FileChange[] {
  const files: FileChange[] = [];
  for (const line of block.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [added, deleted, filePath] = parts;
    if (!filePath) continue;
    files.push({
      path: filePath.trim(),
      // "-" marks a binary file, which has no meaningful line count
      added: added === "-" ? 0 : Number(added) || 0,
      deleted: deleted === "-" ? 0 : Number(deleted) || 0,
    });
  }
  return files;
}

/**
 * Strips conventional-commit noise so that "hotfix:(fix) LP missing" and
 * "fix: LP missing" collapse onto the same key.
 */
export function normalizeSubject(subject: string): string {
  let s = subject.toLowerCase().trim();
  let previous: string;
  do {
    previous = s;
    s = s
      .replace(
        /^(feat|fix|hotfix|chore|docs|style|refactor|perf|test|build|ci|revert|add|update|merge)(\([^)]*\))?!?\s*:\s*/,
        "",
      )
      .replace(/^\([^)]*\)\s*/, "")
      .trim();
  } while (s !== previous && s.length > 0);
  return s.replace(/\s+/g, " ").replace(/[.\s]+$/, "");
}

const FILLER = new Set([
  "fix",
  "fixes",
  "fixed",
  "update",
  "updates",
  "updated",
  "wip",
  "minor",
  "misc",
  "patch",
  "change",
  "changes",
  "changed",
  "tweak",
  "tweaks",
  "cleanup",
  "clean",
  "temp",
  "tmp",
  "debug",
  "log",
  "logs",
  "typo",
  "revert",
  "again",
  "final",
  "test",
  "testing",
  "asdf",
  "aaa",
  "x",
  "stuff",
  "things",
  "small",
  "quick",
  "adjust",
]);

/** A subject carrying no information on its own - we send its diff instead. */
export function isVague(normalized: string): boolean {
  if (!normalized) return true;
  const words = normalized.split(" ").filter(Boolean);
  if (words.every((w) => FILLER.has(w))) return true;
  return words.length < 3 && normalized.length < 14;
}

function isExcluded(filePath: string, excludePaths: string[]): boolean {
  return excludePaths.some((fragment) => fragment && filePath.includes(fragment));
}

/** Collapses commits that share a normalized subject into one work item. */
export function groupCommits(
  commits: Commit[],
  excludePaths: string[],
): { items: WorkItem[]; noise: number } {
  const groups = new Map<string, WorkItem>();
  let noise = 0;

  for (const commit of commits) {
    const signal = commit.files.filter((f) => !isExcluded(f.path, excludePaths));
    // Nothing left to describe: the commit touched only lockfiles and build
    // output, or was empty to begin with. Counted, then dropped.
    if (signal.length === 0) {
      noise += 1;
      continue;
    }

    const normalized = normalizeSubject(commit.subject);
    const key = normalized || commit.sha;
    const existing = groups.get(key);

    if (existing) {
      existing.commitCount += 1;
      existing.shas.push(commit.sha);
      existing.firstDate = commit.date < existing.firstDate ? commit.date : existing.firstDate;
      existing.lastDate = commit.date > existing.lastDate ? commit.date : existing.lastDate;
      mergeFiles(existing, signal);
    } else {
      const item: WorkItem = {
        subject: commit.subject,
        commitCount: 1,
        shas: [commit.sha],
        firstDate: commit.date,
        lastDate: commit.date,
        files: [],
        added: 0,
        deleted: 0,
        vague: isVague(normalized),
      };
      mergeFiles(item, signal);
      groups.set(key, item);
    }
  }

  const items = [...groups.values()].sort((a, b) => a.firstDate.localeCompare(b.firstDate));
  return { items, noise };
}

function mergeFiles(item: WorkItem, files: FileChange[]): void {
  for (const file of files) {
    const existing = item.files.find((f) => f.path === file.path);
    if (existing) {
      existing.added += file.added;
      existing.deleted += file.deleted;
    } else {
      item.files.push({ ...file });
    }
    item.added += file.added;
    item.deleted += file.deleted;
  }
}

/**
 * Fetches a truncated patch for the vague items only. This is what rescues a
 * week of "fix" commits: the model reads the code even when the message is empty.
 */
async function attachDiffs(repo: string, items: WorkItem[], excludePaths: string[]): Promise<void> {
  let budget = MAX_DIFF_CHARS_TOTAL;
  const pathspec = ["--", ".", ...excludePaths.map((p) => `:(exclude,glob)**${p}*`)];

  for (const item of items) {
    if (!item.vague || budget <= 0) continue;
    const [sha] = item.shas;
    if (!sha) continue;
    try {
      const patch = await git(repo, [
        "show",
        sha,
        "--format=",
        "--unified=1",
        "--no-color",
        "--no-ext-diff",
        ...pathspec,
      ]);
      const allowance = Math.min(MAX_DIFF_CHARS_PER_ITEM, budget);
      if (patch.length > allowance) {
        item.diff = `${patch.slice(0, allowance)}\n... [diff truncated]`;
      } else {
        item.diff = patch;
      }
      budget -= item.diff.length;
    } catch {
      // a commit git cannot show (e.g. a broken submodule ref) just loses its diff
    }
  }
}

export async function scanRepo(
  repoPath: string,
  emails: string[],
  since: string,
  until: string,
  allBranches: boolean,
): Promise<RepoScan> {
  const name = path.basename(repoPath);
  try {
    const [mine, total] = await Promise.all([
      emails.length
        ? countCommits(repoPath, since, until, allBranches, emails)
        : Promise.resolve(0),
      countCommits(repoPath, since, until, allBranches),
    ]);
    return {
      name,
      path: repoPath,
      mine,
      total,
      noise: 0,
      // The failure this catches: you commit here under an address that is not
      // in the identity list, so the report silently omits real work.
      identityWarning: emails.length > 0 && total > 0 && mine === 0,
    };
  } catch (error) {
    return {
      name,
      path: repoPath,
      mine: 0,
      total: 0,
      noise: 0,
      identityWarning: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function collectWork(
  repoPath: string,
  emails: string[],
  since: string,
  until: string,
  excludePaths: string[],
  allBranches: boolean,
): Promise<RepoReport> {
  const commits = await readCommits(repoPath, emails, since, until, allBranches);
  const { items, noise } = groupCommits(commits, excludePaths);
  await attachDiffs(repoPath, items, excludePaths);
  return { name: path.basename(repoPath), items, noise };
}
