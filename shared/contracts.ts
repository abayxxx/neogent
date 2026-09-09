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

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface ActionApproval {
  readonly id: string;
  readonly jobId: string;
  readonly action: ActionType;
  readonly target: string;
  readonly payloadDigest: string;
  readonly payload?: JsonValue;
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
  | "action_uncertain"
  | "runner_result_recorded"
  | "job_cancelled";

export const JOB_OUTCOMES = [
  "unsupported",
  "no_changes",
  "changes_ready",
  "validation_failed",
  "actions_completed",
] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

export const RUNNER_RESULT_STATUSES = [
  "changes_ready",
  "no_changes",
  "validation_failed",
  "failed",
  "cancelled",
  "timed_out",
] as const;
export type RunnerResultStatus = (typeof RUNNER_RESULT_STATUSES)[number];

export interface AgentExecutionRecord {
  readonly backend: AgentBackend["kind"];
  readonly status: RunnerResultStatus;
  readonly worktreeHead?: string;
  readonly patchDigest?: string;
  readonly patchPreview?: string;
  readonly patchTruncated?: boolean;
  readonly summary: string;
  readonly validations: readonly ValidationCommandResult[];
  readonly recovery?: WorkspaceRecoveryInstructions;
}

export interface WorkspaceRecoveryInstructions {
  readonly removeWorktree: readonly ["git", "worktree", "remove", string];
  readonly deleteBranch: readonly ["git", "branch", "-d", string];
  readonly note: string;
}

export const ACTION_EXECUTION_STATUSES = ["executing", "completed", "failed", "uncertain"] as const;
export type ActionExecutionStatus = (typeof ACTION_EXECUTION_STATUSES)[number];

export interface ActionExecutionRecord {
  readonly jobId: string;
  readonly action: ActionType;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly status: ActionExecutionStatus;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly detail?: string;
}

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
  readonly execution?: AgentExecutionRecord;
  readonly outcome?: JobOutcome;
  readonly completedActions: readonly ActionType[];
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
    payload: z.json().optional(),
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
      "action_uncertain",
      "runner_result_recorded",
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
    execution: z
      .object({
        backend: z.enum(["codex-cli", "claude-code", "direct-api"]),
        status: z.enum(RUNNER_RESULT_STATUSES),
        worktreeHead: nonEmptyString.max(256).optional(),
        patchDigest: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/)
          .optional(),
        patchPreview: z
          .string()
          .max(64 * 1024)
          .optional(),
        patchTruncated: z.boolean().optional(),
        summary: z.string().max(64 * 1024),
        validations: z.array(
          z
            .object({
              name: z.enum(["test", "typecheck", "lint", "build"]),
              status: z.enum(["passed", "failed", "timed_out", "cancelled", "unavailable"]),
              exitCode: z.number().int().nullable(),
              output: z.string().max(256 * 1024),
              durationMs: z.number().finite().nonnegative(),
              truncated: z.boolean().optional(),
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
    outcome: z.enum(JOB_OUTCOMES).optional(),
    completedActions: z.array(z.enum(ACTION_TYPES)).default([]),
    pendingApproval: actionApprovalSchema.optional(),
    transitions: z.array(jobStateTransitionSchema),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();

import { z } from "zod";

// Phase 1 adapters exchange only normalized, readonly values with the rest of
// the application.  Raw vendor payloads stay at the server boundary.
export interface NormalizedJiraIssuePage {
  readonly issues: readonly NormalizedJiraIssue[];
  readonly nextPageToken?: string;
}

export interface JiraCommentRequest {
  readonly body: string;
}

export interface JiraTransitionRequest {
  readonly transitionId: string;
}

export interface JiraTransition {
  readonly id: string;
  readonly name: string;
  readonly toStatus: string;
}

export interface NormalizedBitbucketCommit {
  readonly hash: string;
  readonly message: string;
  readonly author: string;
  readonly date: string;
  readonly links: { readonly html: string };
}

export interface NormalizedBitbucketComment {
  readonly id: number;
  readonly content: string;
  readonly author: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type BitbucketCommitStatusState = "SUCCESSFUL" | "FAILED" | "INPROGRESS" | "STOPPED";

export interface NormalizedBitbucketStatus {
  readonly key: string;
  readonly state: BitbucketCommitStatusState;
  readonly name?: string;
  readonly description?: string;
  readonly url?: string;
  readonly updatedAt?: string;
}

export interface NormalizedBitbucketDiffstat {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: "added" | "modified" | "removed" | "renamed";
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly isBinary: boolean;
}

export interface NormalizedBitbucketDiff {
  readonly text: string;
  readonly isBinary: boolean;
  readonly truncated: boolean;
}

export interface NormalizedBitbucketPullRequestDetail extends NormalizedBitbucketPullRequest {
  readonly commits: readonly NormalizedBitbucketCommit[];
  readonly comments: readonly NormalizedBitbucketComment[];
  readonly statuses: readonly NormalizedBitbucketStatus[];
  readonly diffstat: readonly NormalizedBitbucketDiffstat[];
}

export interface BitbucketPage<T> {
  readonly values: readonly T[];
  readonly next?: string;
}

export const JIRA_EMAIL_ENV = "JIRA_EMAIL" as const;
export const JIRA_API_TOKEN_ENV = "JIRA_API_TOKEN" as const;
export const BITBUCKET_USERNAME_ENV = "BITBUCKET_USERNAME" as const;
export const BITBUCKET_APP_PASSWORD_ENV = "BITBUCKET_APP_PASSWORD" as const;

export const ATLASSIAN_CREDENTIAL_ENV = Object.freeze({
  jiraEmail: JIRA_EMAIL_ENV,
  jiraApiToken: JIRA_API_TOKEN_ENV,
  bitbucketUsername: BITBUCKET_USERNAME_ENV,
  bitbucketAppPassword: BITBUCKET_APP_PASSWORD_ENV,
});

export interface AtlassianCredentialEnvironment {
  readonly jiraEmail: typeof JIRA_EMAIL_ENV;
  readonly jiraApiToken: typeof JIRA_API_TOKEN_ENV;
}

export interface BitbucketCredentialEnvironment {
  readonly username: typeof BITBUCKET_USERNAME_ENV;
  readonly appPassword: typeof BITBUCKET_APP_PASSWORD_ENV;
}

export interface WorkspaceRequest {
  readonly issueKey: string;
  readonly mappingKey: string;
}

export interface WorkspaceStatus {
  readonly jobId: string;
  readonly issueKey: string;
  readonly path: string;
  readonly branch: string;
  readonly head: string;
  readonly state: "created" | "ready" | "cancelled" | "failed";
}

export const VALIDATION_COMMAND_NAMES = [
  "secret_scan",
  "test",
  "typecheck",
  "lint",
  "build",
] as const;
export type ValidationCommandName = (typeof VALIDATION_COMMAND_NAMES)[number];
export type ValidationCommandStatus =
  | "passed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "unavailable";

export interface ValidationCommandResult {
  readonly name: ValidationCommandName;
  readonly status: ValidationCommandStatus;
  readonly exitCode: number | null;
  readonly output: string;
  readonly durationMs: number;
  readonly truncated?: boolean;
}

export const jiraIssuePageSchema = z
  .object({
    issues: z.array(normalizedJiraIssueSchema),
    nextPageToken: nonEmptyString.optional(),
  })
  .strict();
export const jiraCommentRequestSchema = z.object({ body: nonEmptyString.max(32_768) }).strict();
export const jiraTransitionRequestSchema = z
  .object({ transitionId: nonEmptyString.max(256) })
  .strict();
export const jiraTransitionSchema = z
  .object({ id: nonEmptyString, name: nonEmptyString, toStatus: nonEmptyString })
  .strict();

const bitbucketLinksSchema = z.object({ html: z.string().url() }).strict();
export const bitbucketCommitSchema = z
  .object({
    hash: nonEmptyString,
    message: z.string(),
    author: nonEmptyString,
    date: timestamp,
    links: bitbucketLinksSchema,
  })
  .strict();
export const bitbucketCommentSchema = z
  .object({
    id: z.number().int().positive(),
    content: z.string(),
    author: nonEmptyString,
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();
export const bitbucketStatusSchema = z
  .object({
    key: nonEmptyString,
    state: z.enum(["SUCCESSFUL", "FAILED", "INPROGRESS", "STOPPED"]),
    name: nonEmptyString.optional(),
    description: z.string().optional(),
    url: z
      .string()
      .url()
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return parsed.protocol === "https:" && !parsed.username && !parsed.password;
        } catch {
          return false;
        }
      })
      .optional(),
    updatedAt: timestamp.optional(),
  })
  .strict();
export const bitbucketDiffstatSchema = z
  .object({
    path: nonEmptyString,
    previousPath: nonEmptyString.optional(),
    status: z.enum(["added", "modified", "removed", "renamed"]),
    linesAdded: z.number().int().nonnegative(),
    linesRemoved: z.number().int().nonnegative(),
    isBinary: z.boolean(),
  })
  .strict();
export const bitbucketDiffSchema = z
  .object({ text: z.string(), isBinary: z.boolean(), truncated: z.boolean() })
  .strict();
export const bitbucketPullRequestDetailSchema = normalizedBitbucketPullRequestSchema
  .extend({
    commits: z.array(bitbucketCommitSchema),
    comments: z.array(bitbucketCommentSchema),
    statuses: z.array(bitbucketStatusSchema),
    diffstat: z.array(bitbucketDiffstatSchema),
  })
  .strict();
export const bitbucketPageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ values: z.array(item), next: z.string().url().optional() }).strict();

export const atlassianCredentialEnvironmentSchema = z
  .object({ jiraEmail: z.literal(JIRA_EMAIL_ENV), jiraApiToken: z.literal(JIRA_API_TOKEN_ENV) })
  .strict();
export const bitbucketCredentialEnvironmentSchema = z
  .object({
    username: z.literal(BITBUCKET_USERNAME_ENV),
    appPassword: z.literal(BITBUCKET_APP_PASSWORD_ENV),
  })
  .strict();
export const workspaceRequestSchema = z
  .object({ issueKey: nonEmptyString.max(128), mappingKey: nonEmptyString.max(256) })
  .strict();
export const workspaceStatusSchema = z
  .object({
    jobId: nonEmptyString,
    issueKey: nonEmptyString,
    path: nonEmptyString,
    branch: nonEmptyString,
    head: z.string().regex(/^[0-9a-f]{7,64}$/i),
    state: z.enum(["created", "ready", "cancelled", "failed"]),
  })
  .strict();
export const validationCommandResultSchema = z
  .object({
    name: z.enum(VALIDATION_COMMAND_NAMES),
    status: z.enum(["passed", "failed", "timed_out", "cancelled", "unavailable"]),
    exitCode: z.number().int().nullable(),
    output: z.string().max(256 * 1024),
    durationMs: z.number().finite().nonnegative(),
    truncated: z.boolean().optional(),
  })
  .strict();
export const workspaceRecoveryInstructionsSchema = z
  .object({
    removeWorktree: z.tuple([
      z.literal("git"),
      z.literal("worktree"),
      z.literal("remove"),
      nonEmptyString,
    ]),
    deleteBranch: z.tuple([z.literal("git"), z.literal("branch"), z.literal("-d"), nonEmptyString]),
    note: nonEmptyString.max(4_096),
  })
  .strict();
