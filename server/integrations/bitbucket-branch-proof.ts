import { realpath } from "node:fs/promises";
import path from "node:path";
import type { JobState } from "../../shared/contracts.ts";
import { runGit } from "../workspaces/git-process.ts";

const safeSegmentPattern = /^[A-Za-z0-9._-]+$/;
const safeBranchPattern = /^(?!-)(?!.*(?:\.\.|@\{|[~^:?*[\\]))[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
const safeHeadPattern = /^[0-9a-f]{40,64}$/;
const ELIGIBLE_JOB_STATES = new Set<JobState>([
  "awaiting_approval",
  "executing_action",
  "completed",
]);

export interface BranchDispatchRecord {
  readonly jobId: string;
  readonly issueKey: string;
  readonly jobState: JobState;
  readonly workspace: string;
  readonly repository: string;
  readonly workspaceRoot: string;
  readonly worktreePath: string;
  readonly sourceBranch: string;
}

export interface CompletedJiraBranchProof {
  readonly schema: "neogent.completed-jira-branch.v2";
  readonly jobId: string;
  readonly issueKey: string;
  readonly workspace: string;
  readonly repository: string;
  readonly worktreePath: string;
  readonly worktreeHead: string;
  readonly sourceBranch: string;
  readonly effectiveRemote: string;
}

export interface BranchProofGit {
  readonly run: (
    program: "git",
    args: readonly string[],
    options: { readonly cwd: string },
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

export interface BranchProofVerifier {
  readonly issue: (jobId: string) => Promise<CompletedJiraBranchProof>;
  readonly verify: (proof: unknown) => Promise<CompletedJiraBranchProof>;
}

export interface BranchProofVerifierOptions {
  readonly load: (jobId: string) => Promise<BranchDispatchRecord | undefined>;
  readonly git: BranchProofGit;
}

/**
 * Runs local, non-network Git inspection without redacting values before validation. The returned
 * paths and refs stay inside the proof verifier and are never exposed as command output.
 */
export function createLocalBranchInspectionRunner(): BranchProofGit {
  return Object.freeze({
    async run(_program: "git", args: readonly string[], options: { readonly cwd: string }) {
      try {
        return { exitCode: 0, stdout: await runGit(options.cwd, args), stderr: "" };
      } catch {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
    },
  });
}

export class BranchProofVerificationError extends Error {
  constructor() {
    super("The completed Jira branch proof is invalid or stale.");
    this.name = "BranchProofVerificationError";
  }
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function validBitbucketRemote(value: string, workspace: string, repository: string): boolean {
  const expectedWorkspace = workspace.toLowerCase();
  const expectedRepository = repository.replace(/\.git$/i, "").toLowerCase();
  const scp = /^git@bitbucket\.org:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(value);
  if (scp)
    return (
      scp[1]?.toLowerCase() === expectedWorkspace && scp[2]?.toLowerCase() === expectedRepository
    );
  try {
    const url = new URL(value);
    const segments = url.pathname
      .replace(/^\//, "")
      .replace(/\.git$/i, "")
      .split("/");
    return (
      (url.protocol === "https:" || url.protocol === "ssh:") &&
      url.hostname.toLowerCase() === "bitbucket.org" &&
      url.port === "" &&
      url.password === "" &&
      (url.username === "" || (url.protocol === "ssh:" && url.username === "git")) &&
      url.search === "" &&
      url.hash === "" &&
      segments.length === 2 &&
      segments[0]?.toLowerCase() === expectedWorkspace &&
      segments[1]?.toLowerCase() === expectedRepository
    );
  } catch {
    return false;
  }
}

function assertRecord(record: BranchDispatchRecord): void {
  if (
    !record.jobId ||
    !/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]*$/.test(record.issueKey) ||
    !ELIGIBLE_JOB_STATES.has(record.jobState) ||
    !safeSegmentPattern.test(record.workspace) ||
    !safeSegmentPattern.test(record.repository) ||
    !safeBranchPattern.test(record.sourceBranch) ||
    !path.isAbsolute(record.workspaceRoot) ||
    !path.isAbsolute(record.worktreePath)
  )
    throw new BranchProofVerificationError();
}

function oneLine(value: string): string | undefined {
  const lines = value.trim().split(/\r?\n/).filter(Boolean);
  return lines.length === 1 ? lines[0] : undefined;
}

async function checked(git: BranchProofGit, cwd: string, args: readonly string[]): Promise<string> {
  const result = await git.run("git", args, { cwd });
  if (result.exitCode !== 0) throw new BranchProofVerificationError();
  return result.stdout;
}

async function inspectRecord(
  options: BranchProofVerifierOptions,
  record: BranchDispatchRecord,
): Promise<CompletedJiraBranchProof> {
  assertRecord(record);
  let root: string;
  let worktree: string;
  try {
    [root, worktree] = await Promise.all([
      realpath(record.workspaceRoot),
      realpath(record.worktreePath),
    ]);
  } catch {
    throw new BranchProofVerificationError();
  }
  if (!contained(root, worktree)) throw new BranchProofVerificationError();

  const [topLevelRaw, branchRaw, headRaw, fetchRaw, pushRaw, configRaw] = await Promise.all([
    checked(options.git, worktree, ["rev-parse", "--show-toplevel"]),
    checked(options.git, worktree, ["symbolic-ref", "--short", "HEAD"]),
    checked(options.git, worktree, ["rev-parse", "HEAD"]),
    checked(options.git, worktree, ["remote", "get-url", "--all", "origin"]),
    checked(options.git, worktree, ["remote", "get-url", "--push", "--all", "origin"]),
    checked(options.git, worktree, ["config", "--local", "--name-only", "--null", "--list"]),
  ]);
  const topLevel = oneLine(topLevelRaw);
  const branch = oneLine(branchRaw);
  const head = oneLine(headRaw);
  const fetchRemote = oneLine(fetchRaw);
  const pushRemote = oneLine(pushRaw);
  const unsafeConfig = configRaw
    .split("\0")
    .map((key) => key.toLowerCase())
    .find(
      (key) =>
        /^remote\.origin\.pushurl$/.test(key) ||
        /^url\..*\.(?:push)?insteadof$/.test(key) ||
        /^include(if)?\./.test(key) ||
        /^credential\./.test(key) ||
        /^remote\..*\.(proxy|vcs)$/.test(key) ||
        /^(http\.proxy|https\.proxy|core\.(gitproxy|sshcommand|fsmonitor))$/.test(key),
    );
  let topLevelPath: string | undefined;
  if (topLevel !== undefined) {
    try {
      topLevelPath = await realpath(topLevel);
    } catch {
      throw new BranchProofVerificationError();
    }
  }
  if (
    topLevel === undefined ||
    topLevelPath !== worktree ||
    branch !== record.sourceBranch ||
    head === undefined ||
    !safeHeadPattern.test(head) ||
    fetchRemote === undefined ||
    pushRemote === undefined ||
    fetchRemote !== pushRemote ||
    unsafeConfig !== undefined ||
    !validBitbucketRemote(pushRemote, record.workspace, record.repository)
  )
    throw new BranchProofVerificationError();

  return Object.freeze({
    schema: "neogent.completed-jira-branch.v2",
    jobId: record.jobId,
    issueKey: record.issueKey,
    workspace: record.workspace,
    repository: record.repository,
    worktreePath: worktree,
    worktreeHead: head,
    sourceBranch: record.sourceBranch,
    effectiveRemote: pushRemote,
  });
}

export function createBranchProofVerifier(
  options: BranchProofVerifierOptions,
): BranchProofVerifier {
  const issuedProofs = new WeakMap<object, string>();
  async function issue(jobId: string): Promise<CompletedJiraBranchProof> {
    const record = await options.load(jobId);
    if (record === undefined || record.jobId !== jobId) throw new BranchProofVerificationError();
    const proof = await inspectRecord(options, record);
    issuedProofs.set(proof, jobId);
    return proof;
  }

  async function verify(value: unknown): Promise<CompletedJiraBranchProof> {
    if (value === null || typeof value !== "object") throw new BranchProofVerificationError();
    const jobId = issuedProofs.get(value);
    if (jobId === undefined) throw new BranchProofVerificationError();
    const record = await options.load(jobId);
    if (record === undefined || record.jobId !== jobId) throw new BranchProofVerificationError();
    const current = await inspectRecord(options, record);
    const original = value as CompletedJiraBranchProof;
    if (JSON.stringify(current) !== JSON.stringify(original))
      throw new BranchProofVerificationError();
    return current;
  }

  return Object.freeze({ issue, verify });
}
