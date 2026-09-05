import { describe, expect, it } from "vitest";
import {
  ACTION_DEPENDENCIES,
  ACTION_TYPES,
  type ActionApproval,
  type AgentBackend,
  AUTOMATION_POLICY_DEFAULTS,
  type AuditEvent,
  actionApprovalSchema,
  agentBackendSchema,
  auditEventSchema,
  CLASSIFICATION_KINDS,
  type IssueClassification,
  issueClassificationSchema,
  JOB_STATES,
  jobStateTransitionSchema,
  type NormalizedBitbucketPullRequest,
  type NormalizedJiraIssue,
  normalizedBitbucketPullRequestSchema,
  normalizedJiraIssueSchema,
  type RedactedConnectionStatus,
  redactedConnectionStatusSchema,
} from "../../shared/contracts.ts";

describe("external-work contracts", () => {
  it("defines exhaustive discriminants and the ordered action chain", () => {
    expect(CLASSIFICATION_KINDS).toEqual(["bug", "feature", "maintenance", "unsupported"]);
    expect(JOB_STATES).toEqual([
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
    ]);
    expect(ACTION_TYPES).toEqual([
      "commit",
      "push",
      "create_pull_request",
      "comment_jira",
      "transition_jira",
    ]);
    expect(ACTION_DEPENDENCIES).toEqual({
      commit: [],
      push: ["commit"],
      create_pull_request: ["commit", "push"],
      comment_jira: ["commit", "push", "create_pull_request"],
      transition_jira: ["commit", "push", "create_pull_request", "comment_jira"],
    });
  });

  it("keeps all five automation policies independently disabled", () => {
    expect(AUTOMATION_POLICY_DEFAULTS).toEqual({
      autoCommit: false,
      autoPush: false,
      autoCreatePullRequest: false,
      autoCommentJira: false,
      autoTransitionJira: false,
    });
    expect(Object.keys(AUTOMATION_POLICY_DEFAULTS)).toHaveLength(5);
  });

  it("provides readonly normalized, approval, audit, and redacted DTO shapes", () => {
    const issue: NormalizedJiraIssue = {
      id: "10001",
      key: "APP-1",
      projectKey: "APP",
      summary: "Repair the importer",
      description: "Importer rejects valid input",
      issueType: "Bug",
      status: "Open",
      components: ["backend"],
      labels: ["customer"],
      assigneeAccountId: "account-1",
      updatedAt: "2026-01-02T03:04:05.000Z",
      browseUrl: "https://example.atlassian.net/browse/APP-1",
    };
    const classification: IssueClassification = {
      kind: "bug",
      reason: "Reproducible defect",
      confidence: 0.9,
    };
    const pullRequest: NormalizedBitbucketPullRequest = {
      id: 7,
      title: "Fix importer",
      description: "Repairs parsing",
      state: "OPEN",
      author: "Developer",
      sourceBranch: "fix/app-1",
      destinationBranch: "main",
      repository: { workspace: "acme", slug: "app" },
      links: { html: "https://bitbucket.org/acme/app/pull-requests/7" },
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-03T03:04:05.000Z",
    };
    const approval: ActionApproval = {
      id: "approval-1",
      jobId: "job-1",
      action: "commit",
      target: "fix/app-1",
      payloadDigest: "sha256:digest",
      worktreeHead: "abc123",
      status: "pending",
      requestedAt: "2026-01-02T03:04:05.000Z",
    };
    const audit: AuditEvent = {
      id: "event-1",
      jobId: "job-1",
      kind: "approval_requested",
      occurredAt: "2026-01-02T03:04:05.000Z",
      summary: "Commit approval requested",
      details: { action: "commit" },
    };
    const status: RedactedConnectionStatus = {
      jira: { configured: true, authenticated: true },
      bitbucket: { configured: true, authenticated: false, message: "Login required" },
      agent: { kind: "codex-cli", executable: "codex", status: "authenticated", version: "1.0.0" },
    };

    expect({ issue, classification, pullRequest, approval, audit, status }).toBeDefined();
  });

  it("represents CLI sessions only as executable/status metadata", () => {
    const backends: readonly AgentBackend[] = [
      { kind: "codex-cli", executable: "codex" },
      { kind: "claude-code", executable: "claude" },
      { kind: "direct-api", provider: "anthropic" },
    ];
    expect(backends.map((backend) => backend.kind)).toEqual([
      "codex-cli",
      "claude-code",
      "direct-api",
    ]);
    expect(JSON.stringify(backends)).not.toMatch(/token|secret|password/i);
  });

  it("strictly parses every external boundary contract", () => {
    const timestamp = "2026-01-02T03:04:05.000Z";
    expect(
      issueClassificationSchema.safeParse({ kind: "bug", reason: "Defect", confidence: 0.9 })
        .success,
    ).toBe(true);
    expect(
      normalizedJiraIssueSchema.safeParse({
        id: "1",
        key: "APP-1",
        projectKey: "APP",
        summary: "Defect",
        description: "Details",
        issueType: "Bug",
        status: "Open",
        components: [],
        labels: [],
        updatedAt: timestamp,
        browseUrl: "https://example.atlassian.net/browse/APP-1",
      }).success,
    ).toBe(true);
    expect(
      normalizedBitbucketPullRequestSchema.safeParse({
        id: 1,
        title: "Fix",
        description: "Details",
        state: "OPEN",
        author: "Developer",
        sourceBranch: "fix",
        destinationBranch: "main",
        repository: { workspace: "acme", slug: "app" },
        links: { html: "https://bitbucket.org/acme/app/pull-requests/1" },
        createdAt: timestamp,
        updatedAt: timestamp,
      }).success,
    ).toBe(true);
    expect(
      jobStateTransitionSchema.safeParse({
        from: "queued",
        to: "classifying",
        occurredAt: timestamp,
      }).success,
    ).toBe(true);
    expect(
      actionApprovalSchema.safeParse({
        id: "a",
        jobId: "j",
        action: "commit",
        target: "branch",
        payloadDigest: "digest",
        worktreeHead: "head",
        status: "pending",
        requestedAt: timestamp,
      }).success,
    ).toBe(true);
    expect(
      auditEventSchema.safeParse({
        id: "e",
        kind: "approval_requested",
        occurredAt: timestamp,
        summary: "Requested",
        details: { action: "commit" },
      }).success,
    ).toBe(true);
    expect(agentBackendSchema.safeParse({ kind: "codex-cli", executable: "codex" }).success).toBe(
      true,
    );
    expect(
      redactedConnectionStatusSchema.safeParse({
        jira: { configured: true, authenticated: true },
        bitbucket: { configured: true, authenticated: true },
        agent: { kind: "codex-cli", executable: "codex", status: "authenticated" },
      }).success,
    ).toBe(true);
  });

  it("rejects unsupported, out-of-range, unknown, and credential-shaped DTO data", () => {
    expect(
      issueClassificationSchema.safeParse({ kind: "bug", reason: "Defect", confidence: 1.1 })
        .success,
    ).toBe(false);
    expect(
      jobStateTransitionSchema.safeParse({
        from: "unknown",
        to: "ready",
        occurredAt: "2026-01-02T03:04:05.000Z",
      }).success,
    ).toBe(false);
    expect(
      actionApprovalSchema.safeParse({
        id: "a",
        jobId: "j",
        action: "merge",
        target: "branch",
        payloadDigest: "digest",
        worktreeHead: "head",
        status: "pending",
        requestedAt: "2026-01-02T03:04:05.000Z",
      }).success,
    ).toBe(false);
    expect(
      redactedConnectionStatusSchema.safeParse({
        jira: { configured: true, authenticated: true, token: "forbidden" },
        bitbucket: { configured: true, authenticated: true },
        agent: { kind: "codex-cli", executable: "codex", status: "authenticated" },
      }).success,
    ).toBe(false);
  });
});
