export const CLASSIFICATION_KINDS = ["bug", "feature", "maintenance", "unsupported"] as const;
export type ClassificationKind = (typeof CLASSIFICATION_KINDS)[number];

export interface IssueClassification {
  readonly kind: ClassificationKind;
  readonly reason: string;
  readonly confidence: number;
}

export interface NormalizedJiraIssue {
  readonly id: string;
  readonly key: string;
  readonly projectKey: string;
  readonly summary: string;
  readonly description: string;
  readonly issueType: string;
  readonly status: string;
  readonly components: readonly string[];
  readonly labels: readonly string[];
  readonly assigneeAccountId?: string;
  readonly updatedAt: string;
  readonly browseUrl: string;
}

export interface BitbucketRepositoryRef {
  readonly workspace: string;
  readonly slug: string;
}

export interface NormalizedBitbucketPullRequest {
  readonly id: number;
  readonly title: string;
  readonly description: string;
  readonly state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED";
  readonly author: string;
  readonly sourceBranch: string;
  readonly destinationBranch: string;
  readonly repository: BitbucketRepositoryRef;
  readonly links: { readonly html: string };
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const JOB_STATES = [
  "queued",
  "classifying",
  "ready",
  "running",
  "validation_failed",
  "awaiting_approval",
  "executing_action",
  "completed",
  "failed",
  "cancelled",
] as const;
export type JobState = (typeof JOB_STATES)[number];

export interface JobStateTransition {
  readonly from: JobState;
  readonly to: JobState;
  readonly occurredAt: string;
  readonly reason?: string;
}

export const ACTION_TYPES = [
  "commit",
  "push",
  "create_pull_request",
  "comment_jira",
  "transition_jira",
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export const ACTION_DEPENDENCIES = {
  commit: [],
  push: ["commit"],
  create_pull_request: ["commit", "push"],
  comment_jira: ["commit", "push", "create_pull_request"],
  transition_jira: ["commit", "push", "create_pull_request", "comment_jira"],
} as const satisfies Readonly<Record<ActionType, readonly ActionType[]>>;

export interface AutomationPolicy {
  readonly autoCommit: boolean;
  readonly autoPush: boolean;
  readonly autoCreatePullRequest: boolean;
  readonly autoCommentJira: boolean;
  readonly autoTransitionJira: boolean;
}

export const AUTOMATION_POLICY_DEFAULTS: AutomationPolicy = Object.freeze({
  autoCommit: false,
  autoPush: false,
  autoCreatePullRequest: false,
  autoCommentJira: false,
  autoTransitionJira: false,
});

export type ApprovalStatus = "pending" | "approved" | "rejected" | "consumed" | "stale";

export interface ActionApproval {
  readonly id: string;
  readonly jobId: string;
  readonly action: ActionType;
  readonly target: string;
  readonly payloadDigest: string;
  readonly worktreeHead: string;
  readonly status: ApprovalStatus;
  readonly requestedAt: string;
  readonly decidedAt?: string;
}

export type AuditEventKind =
  | "job_state_changed"
  | "classification_recorded"
  | "approval_requested"
  | "approval_decided"
  | "action_started"
  | "action_completed"
  | "action_failed"
  | "job_cancelled";

export type RedactedAuditValue = string | number | boolean | null;

export interface AuditEvent {
  readonly id: string;
  readonly jobId?: string;
  readonly kind: AuditEventKind;
  readonly occurredAt: string;
  readonly summary: string;
  readonly details: Readonly<Record<string, RedactedAuditValue>>;
}

export type CliAuthenticationStatus = "missing" | "logged_out" | "authenticated" | "incompatible";

export type AgentBackend =
  | { readonly kind: "codex-cli"; readonly executable: string }
  | { readonly kind: "claude-code"; readonly executable: string }
  | { readonly kind: "direct-api"; readonly provider: string };

export type AgentBackendStatus =
  | {
      readonly kind: "codex-cli" | "claude-code";
      readonly executable: string;
      readonly status: CliAuthenticationStatus;
      readonly version?: string;
      readonly loginCommand?: string;
    }
  | { readonly kind: "direct-api"; readonly configured: boolean; readonly provider: string };

export interface RedactedServiceStatus {
  readonly configured: boolean;
  readonly authenticated: boolean;
  readonly message?: string;
}

export interface RedactedConnectionStatus {
  readonly jira: RedactedServiceStatus;
  readonly bitbucket: RedactedServiceStatus;
  readonly agent: AgentBackendStatus;
}

export interface RedactedJobDto {
  readonly id: string;
  readonly issueKey: string;
  readonly state: JobState;
  readonly classification?: IssueClassification;
  readonly pendingApproval?: ActionApproval;
  readonly transitions: readonly JobStateTransition[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface JiraConnectionSettings {
  readonly baseUrl: string;
  readonly jql: string;
}

export interface BitbucketConnectionSettings {
  readonly baseUrl: string;
  readonly workspace: string;
}

export interface RepositoryMapping {
  readonly jiraProjectKey: string;
  readonly jiraComponent?: string;
  readonly localRepository: string;
  readonly bitbucketWorkspace: string;
  readonly bitbucketRepository: string;
}

const nonEmptyString = z.string().trim().min(1);
const timestamp = z.string().datetime({ offset: true });

export const issueClassificationSchema = z
  .object({
    kind: z.enum(CLASSIFICATION_KINDS),
    reason: nonEmptyString,
    confidence: z.number().min(0).max(1),
  })
  .strict();

export const normalizedJiraIssueSchema = z
  .object({
    id: nonEmptyString,
    key: nonEmptyString,
    projectKey: nonEmptyString,
    summary: nonEmptyString,
    description: z.string(),
    issueType: nonEmptyString,
    status: nonEmptyString,
    components: z.array(nonEmptyString),
    labels: z.array(nonEmptyString),
    assigneeAccountId: nonEmptyString.optional(),
    updatedAt: timestamp,
    browseUrl: z.string().url(),
  })
  .strict();

export const normalizedBitbucketPullRequestSchema = z
  .object({
    id: z.number().int().positive(),
    title: nonEmptyString,
    description: z.string(),
    state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]),
    author: nonEmptyString,
    sourceBranch: nonEmptyString,
    destinationBranch: nonEmptyString,
    repository: z.object({ workspace: nonEmptyString, slug: nonEmptyString }).strict(),
    links: z.object({ html: z.string().url() }).strict(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();

export const jobStateTransitionSchema = z
  .object({
    from: z.enum(JOB_STATES),
    to: z.enum(JOB_STATES),
    occurredAt: timestamp,
    reason: nonEmptyString.optional(),
  })
  .strict();

export const actionApprovalSchema = z
  .object({
    id: nonEmptyString,
    jobId: nonEmptyString,
    action: z.enum(ACTION_TYPES),
    target: nonEmptyString,
    payloadDigest: nonEmptyString,
    worktreeHead: nonEmptyString,
    status: z.enum(["pending", "approved", "rejected", "consumed", "stale"]),
    requestedAt: timestamp,
    decidedAt: timestamp.optional(),
  })
  .strict();

const redactedAuditValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const auditEventSchema = z
  .object({
    id: nonEmptyString,
    jobId: nonEmptyString.optional(),
    kind: z.enum([
      "job_state_changed",
      "classification_recorded",
      "approval_requested",
      "approval_decided",
      "action_started",
      "action_completed",
      "action_failed",
      "job_cancelled",
    ]),
    occurredAt: timestamp,
    summary: nonEmptyString,
    details: z.record(z.string(), redactedAuditValueSchema),
  })
  .strict();

export const agentBackendSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("codex-cli"), executable: nonEmptyString }).strict(),
  z.object({ kind: z.literal("claude-code"), executable: nonEmptyString }).strict(),
  z.object({ kind: z.literal("direct-api"), provider: nonEmptyString }).strict(),
]);

const cliBackendStatusSchema = z
  .object({
    kind: z.enum(["codex-cli", "claude-code"]),
    executable: nonEmptyString,
    status: z.enum(["missing", "logged_out", "authenticated", "incompatible"]),
    version: nonEmptyString.optional(),
    loginCommand: nonEmptyString.optional(),
  })
  .strict();
const redactedServiceStatusSchema = z
  .object({
    configured: z.boolean(),
    authenticated: z.boolean(),
    message: z.string().optional(),
  })
  .strict();

export const redactedConnectionStatusSchema = z
  .object({
    jira: redactedServiceStatusSchema,
    bitbucket: redactedServiceStatusSchema,
    agent: z.union([
      cliBackendStatusSchema,
      z
        .object({
          kind: z.literal("direct-api"),
          configured: z.boolean(),
          provider: nonEmptyString,
        })
        .strict(),
    ]),
  })
  .strict();

export const redactedJobDtoSchema = z
  .object({
    id: nonEmptyString,
    issueKey: nonEmptyString,
    state: z.enum(JOB_STATES),
    classification: issueClassificationSchema.optional(),
    pendingApproval: actionApprovalSchema.optional(),
    transitions: z.array(jobStateTransitionSchema),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();

import { z } from "zod";
