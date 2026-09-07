export interface WorkspaceRepositoryMapping {
  readonly jiraProjectKey: string;
  readonly jiraComponent?: string;
  readonly localRepository: string;
  readonly bitbucketWorkspace: string;
  readonly bitbucketRepository: string;
}

export interface WorkspaceIssueRef {
  readonly key: string;
  readonly projectKey: string;
  readonly components: readonly string[];
}

export interface WorkspaceRequest {
  readonly issue: WorkspaceIssueRef;
  readonly mappings: readonly WorkspaceRepositoryMapping[];
  readonly repositoryRoots: readonly string[];
  readonly workspaceRoot: string;
}

export interface WorkspaceRecovery {
  readonly removeWorktree: readonly ["git", "worktree", "remove", string];
  readonly deleteBranch: readonly ["git", "branch", "-d", string];
  readonly note: string;
}

export interface WorkspaceArtifact {
  readonly issueKey: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseHead: string;
  readonly head: string;
  readonly status: string;
  readonly diff: string;
  readonly recovery: WorkspaceRecovery;
}

export interface CancelledWorkspaceArtifact extends WorkspaceArtifact {
  readonly disposition: "preserved";
}

export type WorkspaceErrorCode =
  | "ambiguous_mapping"
  | "unmapped_issue"
  | "invalid_mapping"
  | "repository_escape"
  | "ambiguous_root"
  | "invalid_repository"
  | "dirty_checkout"
  | "detached_head"
  | "unsafe_repository_config"
  | "missing_remote"
  | "unsafe_remote"
  | "remote_mismatch"
  | "unsafe_workspace_root"
  | "workspace_exists"
  | "branch_exists"
  | "workspace_incomplete"
  | "workspace_changed"
  | "artifact_too_large"
  | "git_failed";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  readonly recovery?: WorkspaceRecovery;

  constructor(code: WorkspaceErrorCode, message: string, recovery?: WorkspaceRecovery) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    this.recovery = recovery;
  }
}
