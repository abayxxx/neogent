import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { runGit, runGitCapped, runGitNoIndexDiff, tryGit } from "./git-process.ts";
import { makeIssueBranchName, resolveRepositoryMapping } from "./mapping.ts";
import type {
  CancelledWorkspaceArtifact,
  WorkspaceArtifact,
  WorkspaceRecovery,
  WorkspaceRepositoryMapping,
  WorkspaceRequest,
} from "./types.ts";
import { WorkspaceError } from "./types.ts";

interface PreparedWorkspace {
  readonly repositoryPath: string;
  readonly workspaceRoot: string;
  readonly worktreePath: string;
  readonly metadataPath: string;
  readonly branch: string;
  readonly mapping: WorkspaceRepositoryMapping;
}

interface WorkspaceMetadata {
  readonly version: 1;
  readonly issueKey: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseHead: string;
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

interface ProspectiveWorkspaceRoot {
  readonly path: string;
  readonly existed: boolean;
}

function isPrivateOwnedDirectory(value: Stats): boolean {
  const currentUser = process.getuid?.();
  return (
    !value.isSymbolicLink() &&
    value.isDirectory() &&
    (value.mode & 0o022) === 0 &&
    (currentUser === undefined || value.uid === currentUser)
  );
}

async function resolveProspectiveWorkspaceRoot(
  candidate: string,
): Promise<ProspectiveWorkspaceRoot> {
  const missingSegments: string[] = [];
  let current = path.resolve(candidate);
  while (!(await exists(current))) {
    const parent = path.dirname(current);
    if (parent === current) {
      throw new WorkspaceError("unsafe_workspace_root", "The workspace root cannot be resolved.");
    }
    missingSegments.push(path.basename(current));
    current = parent;
  }
  const ancestorStat = await lstat(current);
  if (!isPrivateOwnedDirectory(ancestorStat)) {
    throw new WorkspaceError(
      "unsafe_workspace_root",
      "The workspace root must have a private, user-owned existing parent.",
    );
  }
  const canonicalAncestor = await realpath(current);
  if (missingSegments.length === 0) {
    const parentStat = await lstat(path.dirname(current));
    if (!isPrivateOwnedDirectory(parentStat)) {
      throw new WorkspaceError(
        "unsafe_workspace_root",
        "The existing workspace root must have a private, user-owned parent.",
      );
    }
    if ((ancestorStat.mode & 0o777) !== 0o700) {
      throw new WorkspaceError(
        "unsafe_workspace_root",
        "An existing dedicated workspace root must already have mode 0700.",
      );
    }
    return { path: canonicalAncestor, existed: true };
  }
  return {
    path: path.join(canonicalAncestor, ...missingSegments.reverse()),
    existed: false,
  };
}

function validateMappingValues(mapping: WorkspaceRepositoryMapping): void {
  const safeSlug = /^[A-Za-z0-9._-]+$/;
  if (
    !safeSlug.test(mapping.jiraProjectKey) ||
    !safeSlug.test(mapping.bitbucketWorkspace) ||
    !safeSlug.test(mapping.bitbucketRepository) ||
    (mapping.jiraComponent !== undefined && mapping.jiraComponent.trim() === "")
  ) {
    throw new WorkspaceError("invalid_mapping", "The selected repository mapping is invalid.");
  }
}

async function prepare(request: WorkspaceRequest): Promise<PreparedWorkspace> {
  const mapping = resolveRepositoryMapping(
    request.issue.projectKey,
    request.issue.components,
    request.mappings,
  );
  validateMappingValues(mapping);

  let repositoryPath: string;
  let roots: readonly string[];
  try {
    repositoryPath = await realpath(mapping.localRepository);
    roots = await Promise.all(request.repositoryRoots.map((root) => realpath(root)));
  } catch {
    throw new WorkspaceError("invalid_repository", "A configured repository path does not exist.");
  }
  const containingRoots = roots.filter((root) => isContained(root, repositoryPath));
  if (containingRoots.length === 0) {
    throw new WorkspaceError(
      "repository_escape",
      "The mapped repository escapes its configured root.",
    );
  }
  if (containingRoots.length !== 1) {
    throw new WorkspaceError(
      "ambiguous_root",
      "The repository is beneath multiple configured roots.",
    );
  }

  const prospective = await resolveProspectiveWorkspaceRoot(request.workspaceRoot);
  const prospectiveWorkspaceRoot = prospective.path;
  if (
    roots.some(
      (root) => root === prospectiveWorkspaceRoot || isContained(root, prospectiveWorkspaceRoot),
    )
  ) {
    throw new WorkspaceError(
      "unsafe_workspace_root",
      "The dedicated workspace root must be outside configured repository roots.",
    );
  }
  if (
    roots.some((root) => isContained(prospectiveWorkspaceRoot, root)) ||
    prospectiveWorkspaceRoot === repositoryPath ||
    isContained(prospectiveWorkspaceRoot, repositoryPath)
  ) {
    throw new WorkspaceError(
      "unsafe_workspace_root",
      "The dedicated workspace root cannot contain repository storage.",
    );
  }
  if (!prospective.existed) {
    await mkdir(prospectiveWorkspaceRoot, { recursive: true, mode: 0o700 });
  }
  const workspaceRoot = await realpath(prospectiveWorkspaceRoot);
  if (workspaceRoot !== prospectiveWorkspaceRoot) {
    throw new WorkspaceError(
      "unsafe_workspace_root",
      "The workspace root changed while resolving it.",
    );
  }
  const workspaceRootStat = await lstat(workspaceRoot);
  const currentUser = process.getuid?.();
  if (
    workspaceRootStat.isSymbolicLink() ||
    !workspaceRootStat.isDirectory() ||
    (workspaceRootStat.mode & 0o777) !== 0o700 ||
    (currentUser !== undefined && workspaceRootStat.uid !== currentUser)
  ) {
    throw new WorkspaceError(
      "unsafe_workspace_root",
      "An existing dedicated workspace root must already have mode 0700.",
    );
  }

  const branch = makeIssueBranchName(request.issue.key);
  const leaf = branch.slice("neogent/".length);
  return {
    repositoryPath,
    workspaceRoot,
    worktreePath: path.join(workspaceRoot, leaf),
    metadataPath: path.join(workspaceRoot, `${leaf}.workspace.json`),
    branch,
    mapping,
  };
}

async function assertWorkspaceRootStable(prepared: PreparedWorkspace): Promise<void> {
  const workspaceStat = await lstat(prepared.workspaceRoot);
  if (
    workspaceStat.isSymbolicLink() ||
    !workspaceStat.isDirectory() ||
    (await realpath(prepared.workspaceRoot)) !== prepared.workspaceRoot
  ) {
    throw new WorkspaceError(
      "unsafe_workspace_root",
      "The dedicated workspace root is no longer safe.",
    );
  }
}

function validRemote(remote: string, mapping: WorkspaceRepositoryMapping): boolean {
  const workspace = mapping.bitbucketWorkspace.toLocaleLowerCase("en-US");
  const repository = mapping.bitbucketRepository.replace(/\.git$/i, "").toLocaleLowerCase("en-US");
  const scp = /^git@bitbucket\.org:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(remote);
  if (scp)
    return (
      scp[1]?.toLocaleLowerCase("en-US") === workspace &&
      scp[2]?.toLocaleLowerCase("en-US") === repository
    );
  try {
    const parsed = new URL(remote);
    const remoteRepository = parsed.pathname
      .replace(/^\//, "")
      .replace(/\.git$/, "")
      .split("/");
    return (
      (parsed.protocol === "https:" || parsed.protocol === "ssh:") &&
      parsed.hostname.toLocaleLowerCase("en-US") === "bitbucket.org" &&
      parsed.port === "" &&
      parsed.password === "" &&
      (parsed.username === "" || (parsed.protocol === "ssh:" && parsed.username === "git")) &&
      parsed.search === "" &&
      parsed.hash === "" &&
      remoteRepository.length === 2 &&
      remoteRepository[0]?.toLocaleLowerCase("en-US") === workspace &&
      remoteRepository[1]?.toLocaleLowerCase("en-US") === repository
    );
  } catch {
    return false;
  }
}

async function assertRepositorySafe(prepared: PreparedWorkspace): Promise<string> {
  const topLevel = (await runGit(prepared.repositoryPath, ["rev-parse", "--show-toplevel"])).trim();
  if ((await realpath(topLevel)) !== prepared.repositoryPath) {
    throw new WorkspaceError("invalid_repository", "The mapped path is not a Git repository root.");
  }
  if ((await runGit(prepared.repositoryPath, ["status", "--porcelain=v1", "-z"])) !== "") {
    throw new WorkspaceError(
      "dirty_checkout",
      "The active checkout must be clean before workspace creation.",
    );
  }
  const symbolicHead = await tryGit(prepared.repositoryPath, ["symbolic-ref", "-q", "HEAD"]);
  if (!symbolicHead?.trim()) {
    throw new WorkspaceError("detached_head", "The active checkout has a detached HEAD.");
  }

  const fetchRemotes = (
    await tryGit(prepared.repositoryPath, ["remote", "get-url", "--all", "origin"])
  )
    ?.split("\n")
    .filter((remote) => remote !== "");
  const pushRemotes = (
    await tryGit(prepared.repositoryPath, ["remote", "get-url", "--push", "--all", "origin"])
  )
    ?.split("\n")
    .filter((remote) => remote !== "");
  const remotes = [...(fetchRemotes ?? []), ...(pushRemotes ?? [])];
  if (fetchRemotes?.length !== 1 || pushRemotes?.length !== 1)
    throw new WorkspaceError("missing_remote", "The mapped repository has no origin remote.");
  const invalidRemote = remotes.find(
    (remote) => /^[A-Za-z][A-Za-z0-9+.-]*::/.test(remote) || !validRemote(remote, prepared.mapping),
  );
  if (invalidRemote !== undefined) {
    const standardButWrong = /^(?:https:\/\/|ssh:\/\/git@|git@)bitbucket\.org[/:]/i.test(
      invalidRemote,
    );
    throw new WorkspaceError(
      standardButWrong ? "remote_mismatch" : "unsafe_remote",
      standardButWrong
        ? "The origin remote does not match the explicit Bitbucket mapping."
        : "The origin remote uses an unsafe transport or helper.",
    );
  }
  return (await runGit(prepared.repositoryPath, ["rev-parse", "HEAD"])).trim();
}

function recovery(prepared: PreparedWorkspace): WorkspaceRecovery {
  return {
    removeWorktree: ["git", "worktree", "remove", prepared.worktreePath],
    deleteBranch: ["git", "branch", "-d", prepared.branch],
    note: "Inspect and preserve the status/diff artifact first. Run these commands manually; neogent never removes the worktree or branch automatically.",
  };
}

async function writeMetadata(metadataPath: string, metadata: WorkspaceMetadata): Promise<void> {
  const temporary = `${metadataPath}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(metadata)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, metadataPath);
  await chmod(metadataPath, 0o600);
}

async function readMetadata(
  prepared: PreparedWorkspace,
  issueKey: string,
): Promise<WorkspaceMetadata> {
  try {
    const value: unknown = JSON.parse(await readFile(prepared.metadataPath, "utf8"));
    if (
      typeof value !== "object" ||
      value === null ||
      !("version" in value) ||
      value.version !== 1 ||
      !("issueKey" in value) ||
      value.issueKey !== issueKey ||
      !("repositoryPath" in value) ||
      value.repositoryPath !== prepared.repositoryPath ||
      !("worktreePath" in value) ||
      value.worktreePath !== prepared.worktreePath ||
      !("branch" in value) ||
      value.branch !== prepared.branch ||
      !("baseHead" in value) ||
      typeof value.baseHead !== "string" ||
      !/^[a-f0-9]{40,64}$/.test(value.baseHead)
    )
      throw new Error("invalid metadata");
    return {
      version: 1,
      issueKey: value.issueKey,
      repositoryPath: value.repositoryPath,
      worktreePath: value.worktreePath,
      branch: value.branch,
      baseHead: value.baseHead,
    };
  } catch {
    throw new WorkspaceError(
      "workspace_incomplete",
      "Workspace recovery metadata is missing or invalid.",
      recovery(prepared),
    );
  }
}

interface CapturedState {
  readonly head: string;
  readonly status: string;
  readonly diff: string;
}

const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 512;

function remainingArtifactBytes(used: number): number {
  const remaining = MAX_ARTIFACT_BYTES - used;
  if (remaining < 0) {
    throw new WorkspaceError(
      "artifact_too_large",
      "The workspace approval artifact exceeds its safe size limit.",
    );
  }
  return remaining;
}

async function captureState(prepared: PreparedWorkspace): Promise<CapturedState> {
  const headBefore = (await runGit(prepared.worktreePath, ["rev-parse", "HEAD"])).trim();
  const status = await runGitCapped(
    prepared.worktreePath,
    ["status", "--porcelain=v1", "-z"],
    MAX_ARTIFACT_BYTES + 1,
  );
  let usedBytes = Buffer.byteLength(status);
  remainingArtifactBytes(usedBytes);
  const trackedDiff = await runGitCapped(
    prepared.worktreePath,
    ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", "--"],
    remainingArtifactBytes(usedBytes) + 1,
  );
  usedBytes += Buffer.byteLength(trackedDiff);
  remainingArtifactBytes(usedBytes);
  const untrackedOutput = await runGitCapped(
    prepared.worktreePath,
    ["ls-files", "--others", "--exclude-standard", "-z"],
    MAX_ARTIFACT_BYTES + 1,
  );
  const untrackedFiles = untrackedOutput.split("\0").filter((file) => file !== "");
  if (untrackedFiles.length > MAX_UNTRACKED_FILES) {
    throw new WorkspaceError(
      "artifact_too_large",
      "The workspace approval artifact contains too many untracked files.",
    );
  }
  const untrackedDiffs: string[] = [];
  for (const file of untrackedFiles) {
    const diff = await runGitNoIndexDiff(
      prepared.worktreePath,
      file,
      remainingArtifactBytes(usedBytes) + 1,
    );
    usedBytes += Buffer.byteLength(diff);
    remainingArtifactBytes(usedBytes);
    untrackedDiffs.push(diff);
  }
  const headAfter = (await runGit(prepared.worktreePath, ["rev-parse", "HEAD"])).trim();
  if (headBefore !== headAfter) {
    throw new WorkspaceError(
      "workspace_changed",
      "The workspace HEAD changed while its approval artifact was captured.",
      recovery(prepared),
    );
  }
  return { head: headAfter, status, diff: [trackedDiff, ...untrackedDiffs].join("") };
}

async function capture(
  prepared: PreparedWorkspace,
  metadata: WorkspaceMetadata,
): Promise<WorkspaceArtifact> {
  if (!(await exists(prepared.worktreePath))) {
    throw new WorkspaceError(
      "workspace_incomplete",
      "The preserved worktree is missing.",
      recovery(prepared),
    );
  }
  const commonDirRaw = (
    await runGit(prepared.worktreePath, ["rev-parse", "--git-common-dir"])
  ).trim();
  const commonDir = await realpath(path.resolve(prepared.worktreePath, commonDirRaw));
  const expectedCommonDir = await realpath(path.join(prepared.repositoryPath, ".git"));
  const branch = (await tryGit(prepared.worktreePath, ["symbolic-ref", "--short", "HEAD"]))?.trim();
  if (commonDir !== expectedCommonDir || branch !== prepared.branch) {
    throw new WorkspaceError(
      "workspace_incomplete",
      "The worktree no longer matches its recorded repository and branch.",
      recovery(prepared),
    );
  }
  const first = await captureState(prepared);
  const second = await captureState(prepared);
  if (first.head !== second.head || first.status !== second.status || first.diff !== second.diff) {
    throw new WorkspaceError(
      "workspace_changed",
      "The workspace changed while its approval artifact was captured; retry after writes stop.",
      recovery(prepared),
    );
  }
  return {
    issueKey: metadata.issueKey,
    repositoryPath: prepared.repositoryPath,
    worktreePath: prepared.worktreePath,
    branch: prepared.branch,
    baseHead: metadata.baseHead,
    head: second.head,
    status: second.status,
    diff: second.diff,
    recovery: recovery(prepared),
  };
}

export async function createIssueWorkspace(request: WorkspaceRequest): Promise<WorkspaceArtifact> {
  const prepared = await prepare(request);
  const baseHead = await assertRepositorySafe(prepared);
  if ((await exists(prepared.worktreePath)) || (await exists(prepared.metadataPath))) {
    throw new WorkspaceError(
      "workspace_exists",
      "An artifact already exists for this issue.",
      recovery(prepared),
    );
  }
  if (
    (await runGit(prepared.repositoryPath, ["branch", "--list", prepared.branch])).trim() !== ""
  ) {
    throw new WorkspaceError(
      "branch_exists",
      "The deterministic issue branch already exists.",
      recovery(prepared),
    );
  }
  await assertWorkspaceRootStable(prepared);
  try {
    await runGit(prepared.repositoryPath, [
      "worktree",
      "add",
      "-b",
      prepared.branch,
      prepared.worktreePath,
      baseHead,
    ]);
    const metadata: WorkspaceMetadata = {
      version: 1,
      issueKey: request.issue.key,
      repositoryPath: prepared.repositoryPath,
      worktreePath: prepared.worktreePath,
      branch: prepared.branch,
      baseHead,
    };
    await writeMetadata(prepared.metadataPath, metadata);
    return await capture(prepared, metadata);
  } catch (error) {
    if (error instanceof WorkspaceError) {
      if (error.recovery !== undefined) throw error;
      throw new WorkspaceError(error.code, error.message, recovery(prepared));
    }
    throw new WorkspaceError(
      "git_failed",
      "Workspace creation failed; any partial artifacts were preserved for inspection.",
      recovery(prepared),
    );
  }
}

export async function resumeIssueWorkspace(request: WorkspaceRequest): Promise<WorkspaceArtifact> {
  const prepared = await prepare(request);
  await assertRepositorySafe(prepared);
  return capture(prepared, await readMetadata(prepared, request.issue.key));
}

export async function cancelIssueWorkspace(
  request: WorkspaceRequest,
): Promise<CancelledWorkspaceArtifact> {
  const artifact = await resumeIssueWorkspace(request);
  return { ...artifact, disposition: "preserved" };
}
