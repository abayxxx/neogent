import type { ContextSnapshot } from "../context.ts";
import type { AgentEventHub } from "../events.ts";
import type { V2JiraTask } from "../jira.ts";

export type BackendKind = "codex-app-server" | "claude-agent-sdk" | "9router";

export type BackendReadinessStatus =
  | "ready"
  | "missing_executable"
  | "logged_out"
  | "incompatible_version"
  | "missing_credentials"
  | "unreachable";

export type ModelCapability = "interactive" | "one_shot";

export interface BackendStatus {
  readonly kind: BackendKind;
  readonly status: BackendReadinessStatus;
  readonly message?: string;
  readonly version?: string;
  readonly pinnedRange?: string;
  readonly modelCapability?: ModelCapability;
}

export interface AgentExecutionOptions {
  readonly task: V2JiraTask;
  readonly snapshot: ContextSnapshot;
  readonly worktreePath: string;
  readonly gitRoot: string;
  readonly eventHub: AgentEventHub;
  readonly onToken?: (chunk: string) => void;
  readonly signal?: AbortSignal;
}

export interface AgentExecutionResult {
  readonly success: boolean;
  readonly summary: string;
  readonly patchPreview?: string;
  readonly patchDigest?: string;
  readonly filesChanged?: readonly string[];
  readonly error?: string;
}

export interface CodingAgentBackend {
  readonly kind: BackendKind;
  checkReadiness(): Promise<BackendStatus>;
  execute(options: AgentExecutionOptions): Promise<AgentExecutionResult>;
}
