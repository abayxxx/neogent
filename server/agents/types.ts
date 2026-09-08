import type {
  AgentBackend,
  AgentBackendStatus,
  NormalizedJiraIssue,
} from "../../shared/contracts.ts";

export type AgentEventType = "progress" | "message" | "result" | "error";

export interface AgentProgressEvent {
  readonly type: AgentEventType;
  readonly message: string;
}

export type AgentRunStatus =
  | "succeeded"
  | "no_changes"
  | "validation_failed"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface CodingIssueManifest {
  readonly schema: "neogent.coding-issue.v1";
  readonly issue: Pick<
    NormalizedJiraIssue,
    "key" | "summary" | "description" | "issueType" | "components" | "labels"
  >;
  readonly policy: {
    readonly worktreeOnly: true;
    readonly remoteActionsAuthorized: false;
    readonly externalTextTrusted: false;
  };
}

export interface CodingRunRequest {
  readonly worktree: string;
  readonly manifest: CodingIssueManifest;
  readonly signal?: AbortSignal;
}

export interface AgentProcessResult {
  readonly status: Exclude<AgentRunStatus, "no_changes" | "validation_failed">;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly events: readonly AgentProgressEvent[];
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly outputTruncated: boolean;
}

export interface CodingRunner {
  run(request: CodingRunRequest): Promise<AgentProcessResult>;
}

export interface DirectApiTransport {
  run(input: string, signal?: AbortSignal): AsyncIterable<unknown>;
}

export interface AgentReadinessChecker {
  check(backend: AgentBackend): Promise<AgentBackendStatus>;
}

export interface LaneHandle<T> {
  readonly result: Promise<T>;
  cancel(): boolean;
}
