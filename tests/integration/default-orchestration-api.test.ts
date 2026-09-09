import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeProtectedActionAuthorization } from "../../server/integrations/authorization.ts";
import { EventBuffer } from "../../server/orchestration/events.ts";
import { AUTOMATION_POLICY_DEFAULTS, type NormalizedJiraIssue } from "../../shared/contracts.ts";
import type { PersistedConfig } from "../../shared/types.ts";

const fixture = vi.hoisted(() => ({
  head: "a".repeat(40),
  runnerCalls: 0,
  blockCommit: false,
  commitStarted: false,
  jiraSentinel: "",
  runnerInput: "",
  modelInputs: [] as string[],
  providerCredentials: true,
  issueType: "Bug",
  artifactStatus: " M src/parser.ts",
  artifactDiff: "diff --git a/src/parser.ts b/src/parser.ts\n+fixed\n",
  runnerStatus: "succeeded",
  validationStatus: "passed",
  worktreePath: "/tmp/neogent-worktree",
}));

const issue: NormalizedJiraIssue = {
  id: "1",
  key: "APP-1",
  projectKey: "APP",
  summary: "Fix parser",
  description: "Untrusted issue data",
  issueType: "Bug",
  status: "Open",
  components: [],
  labels: [],
  updatedAt: "2026-09-07T00:00:00.000Z",
  browseUrl: "https://team.atlassian.net/browse/APP-1",
};

const config: PersistedConfig = {
  version: 2,
  roots: ["/tmp/repos"],
  emails: ["dev@example.test"],
  provider: "anthropic",
  model: "test-model",
  baseUrl: "",
  excludeRepos: [],
  excludePaths: [],
  language: "en",
  scanDepth: 2,
  allBranches: true,
  reportStyle: "",
  jira: { baseUrl: "https://team.atlassian.net", jql: "project = APP" },
  bitbucket: { baseUrl: "https://api.bitbucket.org/2.0", workspace: "team" },
  mappings: [
    {
      jiraProjectKey: "APP",
      localRepository: "/tmp/repos/app",
      bitbucketWorkspace: "team",
      bitbucketRepository: "app",
    },
  ],
  automation: { ...AUTOMATION_POLICY_DEFAULTS },
  agentBackend: { kind: "codex-cli", executable: "codex" },
};

vi.mock("../../server/config.ts", () => ({ loadConfig: async () => structuredClone(config) }));

vi.mock("../../server/agents/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/agents/index.ts")>();
  return {
    ...actual,
    CliAgentReadinessChecker: class {
      async check() {
        return { kind: "codex-cli", executable: "codex", status: "authenticated", version: "1" };
      }
    },
    resolveTrustedExecutable: async () => "/usr/bin/true",
    createCodexRunner: () => ({
      run: async (input: unknown) => {
        fixture.runnerCalls += 1;
        fixture.runnerInput = JSON.stringify(input);
        return {
          status: fixture.runnerStatus,
          exitCode: 0,
          signal: null,
          events: [{ type: "result", message: "changed" }],
          stdout: "",
          stderr: "",
          stdoutBytes: 0,
          stderrBytes: 0,
          outputTruncated: false,
        };
      },
    }),
    createClaudeRunner: () => ({
      run: async (input: unknown) => {
        fixture.runnerCalls += 1;
        fixture.runnerInput = JSON.stringify(input);
        return {
          status: fixture.runnerStatus,
          exitCode: 0,
          signal: null,
          events: [{ type: "result", message: "changed" }],
          stdout: "",
          stderr: "",
          stdoutBytes: 0,
          stderrBytes: 0,
          outputTruncated: false,
        };
      },
    }),
    enforceRunnerGitBoundary: async () => undefined,
  };
});

vi.mock("../../server/workspaces/lifecycle.ts", () => {
  const artifact = () => ({
    issueKey: "APP-1",
    repositoryPath: "/tmp/repos/app",
    worktreePath: fixture.worktreePath,
    branch: "neogent/app-1",
    baseHead: "a".repeat(40),
    head: fixture.head,
    status: fixture.artifactStatus,
    diff: fixture.artifactDiff,
    recovery: {
      removeWorktree: ["git", "worktree", "remove", "/tmp/neogent-worktree"],
      deleteBranch: ["git", "branch", "-d", "neogent/app-1"],
      note: "Preserved for recovery.",
    },
  });
  return {
    createIssueWorkspace: async () => artifact(),
    resumeIssueWorkspace: async () => artifact(),
  };
});

vi.mock("../../server/agents/context.ts", () => ({ collectDirectApiContext: async () => [] }));
vi.mock("../../server/workspaces/git-process.ts", () => ({
  runGit: async (_cwd: string, args: readonly string[]) =>
    args[0] === "symbolic-ref" ? "main\n" : `${fixture.head}\n`,
}));

vi.mock("../../server/actions/git-commit.ts", () => ({
  createGitCommitDispatcher: () => ({
    dispatch: async (binding: unknown, authorization: unknown, signal?: AbortSignal) => {
      consumeProtectedActionAuthorization(authorization, binding);
      if (fixture.blockCommit) {
        fixture.commitStarted = true;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) return reject(signal.reason);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      fixture.head = "b".repeat(40);
      return { head: fixture.head };
    },
  }),
}));

vi.mock("../../server/integrations/bitbucket-branch-proof.ts", () => ({
  createLocalBranchInspectionRunner: () => ({ run: vi.fn() }),
  createBranchProofVerifier: () => ({
    issue: async (jobId: string) => ({
      schema: "neogent.completed-jira-branch.v2",
      jobId,
      issueKey: "APP-1",
      workspace: "team",
      repository: "app",
      worktreePath: "/tmp/neogent-worktree",
      worktreeHead: fixture.head,
      sourceBranch: "neogent/app-1",
      effectiveRemote: "https://bitbucket.org/team/app.git",
    }),
    verify: async (proof: unknown) => proof,
  }),
}));

vi.mock("../../server/integrations/bitbucket-actions.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../server/integrations/bitbucket-actions.ts")>();
  return {
    ...actual,
    createBitbucketActions: () => ({
      pushBranch: async (
        proof: { sourceBranch: string; worktreeHead: string },
        authorization: unknown,
        requestId: string,
      ) => {
        consumeProtectedActionAuthorization(
          authorization,
          actual.createPushBinding(requestId, proof),
        );
        return { branch: proof.sourceBranch, head: proof.worktreeHead };
      },
      createPullRequest: async (
        proof: unknown,
        input: unknown,
        authorization: unknown,
        requestId: string,
      ) => {
        consumeProtectedActionAuthorization(
          authorization,
          actual.createCreatePullRequestBinding(requestId, proof, input),
        );
        return pullRequest;
      },
    }),
  };
});

const pullRequest = {
  id: 7,
  title: "APP-1: Fix parser",
  description: "Safe",
  state: "OPEN" as const,
  author: "Dev",
  sourceBranch: "neogent/app-1",
  destinationBranch: "main",
  repository: { workspace: "team", slug: "app" },
  links: { html: "https://bitbucket.org/team/app/pull-requests/7" },
  createdAt: "2026-09-07T00:00:00.000Z",
  updatedAt: "2026-09-07T00:00:00.000Z",
  commits: [],
  comments: [],
  diffstat: [],
  statuses: [],
  reviewers: [],
};

vi.mock("../../server/integrations/bitbucket-readonly.ts", () => ({
  createBitbucketReadonlyClient: () => ({
    listPullRequests: async () => [pullRequest],
    getPullRequestDetail: async () => pullRequest,
    getDiff: async () => ({ text: "diff", isBinary: false, truncated: false }),
  }),
}));

vi.mock("../../server/integrations/jira.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/integrations/jira.ts")>();
  return {
    ...actual,
    resolveJiraApiTokenCredential: () => ({
      kind: "basic",
      email: "dev@example.test",
      apiToken: "test-placeholder",
    }),
    createJiraClient: () => ({
      read: {
        searchIssues: async () => [
          {
            ...issue,
            issueType: fixture.issueType,
            ...(fixture.jiraSentinel ? { description: `Investigate ${fixture.jiraSentinel}` } : {}),
          },
          { ...issue, id: "2", key: "APP-2", issueType: fixture.issueType },
        ],
        getIssue: async () => issue,
        listTransitions: async () => [{ id: "31", name: "Resolve", toStatus: "Done" }],
      },
      comments: {
        addComment: async (
          request: Parameters<typeof actual.jiraCommentBinding>[0],
          authorization: unknown,
        ) => {
          consumeProtectedActionAuthorization(authorization, actual.jiraCommentBinding(request));
          return { id: "comment-1" };
        },
      },
      transitions: {
        transitionIssue: async (
          request: Parameters<typeof actual.jiraTransitionBinding>[0],
          authorization: unknown,
        ) => {
          consumeProtectedActionAuthorization(authorization, actual.jiraTransitionBinding(request));
          return { transitioned: true };
        },
      },
    }),
  };
});

vi.mock("../../server/validation/runner.ts", () => ({
  ValidationRunner: class {
    async snapshot() {
      return { commands: { test: ["node", "test.js"] } };
    }
    run() {
      return {
        result: Promise.resolve({
          name: "test",
          status: fixture.validationStatus,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          startedAt: "2026-09-07T00:00:00.000Z",
          finishedAt: "2026-09-07T00:00:01.000Z",
        }),
      };
    }
  },
}));

vi.mock("../../server/providers.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/providers.ts")>();
  return {
    ...actual,
    resolveProvider: () => ({ preset: { id: "anthropic", label: "Anthropic" } }),
    hasCredentials: () => fixture.providerCredentials,
    streamCompletion: async function* ({ system, user }: { system: string; user: string }) {
      fixture.modelInputs.push(user);
      if (system.includes("operations")) {
        yield JSON.stringify({ type: "result", message: "changed", operations: [] });
      } else if (system.includes("purpose")) {
        yield JSON.stringify({
          purpose: "Fix parser",
          keyChanges: "Parser updated",
          risks: "Low",
          testsCi: "Passed",
          reviewerAttention: "Parser",
        });
      } else {
        yield JSON.stringify({ kind: "bug", reason: "Fallback", confidence: 0.9 });
      }
    },
  };
});

const apis: { close(): Promise<void> }[] = [];

beforeEach(async () => {
  fixture.head = "a".repeat(40);
  fixture.runnerCalls = 0;
  fixture.blockCommit = false;
  fixture.commitStarted = false;
  fixture.jiraSentinel = "";
  fixture.runnerInput = "";
  fixture.modelInputs = [];
  fixture.providerCredentials = true;
  fixture.issueType = "Bug";
  fixture.artifactStatus = " M src/parser.ts";
  fixture.artifactDiff = "diff --git a/src/parser.ts b/src/parser.ts\n+fixed\n";
  fixture.runnerStatus = "succeeded";
  fixture.validationStatus = "passed";
  fixture.worktreePath = path.join(await realpath(tmpdir()), "neogent-worktree");
  config.jira.baseUrl = "https://team.atlassian.net";
  config.bitbucket.workspace = "team";
  config.automation = { ...AUTOMATION_POLICY_DEFAULTS };
  config.agentBackend = { kind: "codex-cli", executable: "codex" };
});

afterEach(async () => Promise.all(apis.splice(0).map((api) => api.close())));

async function createApi(stateDir?: string) {
  const { DefaultOrchestrationApi } = await import("../../server/orchestration/default-api.ts");
  const api = await DefaultOrchestrationApi.create(
    new EventBuffer(),
    stateDir ?? (await mkdtemp(path.join(tmpdir(), "neogent-default-api-"))),
  );
  apis.push(api);
  return api;
}

async function waitForState(
  api: Awaited<ReturnType<typeof createApi>>,
  jobId: string,
  state: string,
) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const job = await api.getJob(jobId);
    if (job.state === state) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Job did not reach ${state}.`);
}

async function waitForApproval(api: Awaited<ReturnType<typeof createApi>>, jobId: string) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const job = await api.getJob(jobId);
    if (job.pendingApproval) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Job did not create an approval: ${JSON.stringify(await api.getJob(jobId))}`);
}

describe("default orchestration service", () => {
  it("runs the real production coordinator through every enabled protected action", async () => {
    config.automation = {
      autoCommit: true,
      autoPush: true,
      autoCreatePullRequest: true,
      autoCommentJira: true,
      autoTransitionJira: true,
    };
    const api = await createApi();
    await expect(api.connections()).resolves.toMatchObject({ agent: { status: "authenticated" } });
    await expect(api.refreshInbox()).resolves.toMatchObject([issue, { key: "APP-2" }]);
    const queued = await api.executeIssue({ issueKey: "APP-1", requestId: "request-auto" });
    const completed = await waitForState(api, queued.id, "completed");
    expect(completed).toMatchObject({
      outcome: "actions_completed",
      completedActions: [
        "commit",
        "push",
        "create_pull_request",
        "comment_jira",
        "transition_jira",
      ],
    });
    expect(fixture.runnerCalls).toBe(1);
    await expect(
      api.executeIssue({ issueKey: "APP-1", requestId: "request-auto" }),
    ).resolves.toMatchObject({ id: queued.id });
  });

  it("supports a manual approval, exact action execution, next-action pause, and rejection", async () => {
    const api = await createApi();
    await api.refreshInbox();
    const queued = await api.executeIssue({ issueKey: "APP-1", requestId: "request-manual" });
    await waitForState(api, queued.id, "awaiting_approval");
    const waiting = await waitForApproval(api, queued.id);
    const commit = waiting.pendingApproval;
    if (!commit) throw new Error("Missing commit approval.");
    await api.decideApproval(commit.id, "approve");
    const result = await api.executeAction(queued.id, {
      approvalId: commit.id,
      action: commit.action,
      target: commit.target,
      payload: commit.payload,
      worktreeHead: commit.worktreeHead,
    });
    expect(result.job).toMatchObject({ completedActions: ["commit"] });
    expect(result.job.pendingApproval).toMatchObject({ action: "push", status: "pending" });
    await expect(
      api.executeAction(queued.id, {
        approvalId: commit.id,
        action: commit.action,
        target: commit.target,
        payload: commit.payload,
        worktreeHead: commit.worktreeHead,
      }),
    ).rejects.toThrow();
    const rejected = await api.decideApproval(result.job.pendingApproval.id, "reject");
    expect(rejected.job.state).toBe("cancelled");
  });

  it("serves read-only pull request digest, summary, and audit operations", async () => {
    const api = await createApi();
    await expect(api.listPullRequests("app")).resolves.toEqual([pullRequest]);
    await expect(api.getPullRequest("app", 7)).resolves.toEqual(pullRequest);
    const digest = await api.createDigest({ repository: "app", pullRequestId: 7 });
    expect(digest.preview).toBe(digest.modelInput);
    await expect(api.createSummary({ repository: "app", pullRequestId: 7 })).resolves.toMatchObject(
      {
        sections: { purpose: "Fix parser" },
      },
    );
    await expect(api.audit(undefined, 10)).resolves.toMatchObject({ events: [] });
  });

  it("executes an approved action after restart using persisted Jira context", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "neogent-default-restart-"));
    const first = await createApi(stateDir);
    await first.refreshInbox();
    const queued = await first.executeIssue({ issueKey: "APP-1", requestId: "request-restart" });
    const waiting = await waitForApproval(first, queued.id);
    const commit = waiting.pendingApproval;
    if (!commit) throw new Error("Missing commit approval.");
    await first.close();
    apis.splice(apis.indexOf(first), 1);

    const restarted = await createApi(stateDir);
    await restarted.decideApproval(commit.id, "approve");
    await expect(
      restarted.executeAction(queued.id, {
        approvalId: commit.id,
        action: commit.action,
        target: commit.target,
        payload: commit.payload,
        worktreeHead: commit.worktreeHead,
      }),
    ).resolves.toMatchObject({ job: { completedActions: ["commit"] } });
  });

  it("redacts credential-shaped Jira text before persistence or model execution", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "neogent-default-secret-"));
    fixture.jiraSentinel = ["ghp", "ZaYxWv9876543210ZaYxWv9876543210"].join("_");
    const api = await createApi(stateDir);
    const refreshed = await api.refreshInbox();
    expect(refreshed[0]?.description).not.toContain(fixture.jiraSentinel);
    expect(refreshed[0]?.description).toContain("[REDACTED]");
    const queued = await api.executeIssue({ issueKey: "APP-1", requestId: "request-secret" });
    await waitForApproval(api, queued.id);
    const persisted = await readFile(path.join(stateDir, "jobs.v1.json"), "utf8");
    expect(persisted).not.toContain(fixture.jiraSentinel);
    expect(fixture.runnerInput).not.toContain(fixture.jiraSentinel);
    expect(fixture.modelInputs.join("\n")).not.toContain(fixture.jiraSentinel);
    expect(persisted).toContain("[REDACTED]");
  });

  it("cancels a blocking protected action and leaves its dispatch uncertain", async () => {
    const api = await createApi();
    await api.refreshInbox();
    const queued = await api.executeIssue({ issueKey: "APP-1", requestId: "request-cancel" });
    const waiting = await waitForApproval(api, queued.id);
    const commit = waiting.pendingApproval;
    if (!commit) throw new Error("Missing commit approval.");
    await api.decideApproval(commit.id, "approve");
    fixture.blockCommit = true;
    const execution = api.executeAction(queued.id, {
      approvalId: commit.id,
      action: commit.action,
      target: commit.target,
      payload: commit.payload,
      worktreeHead: commit.worktreeHead,
    });
    for (let attempt = 0; attempt < 100 && !fixture.commitStarted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fixture.commitStarted).toBe(true);
    await expect(api.cancelJob(queued.id)).resolves.toMatchObject({ state: "cancelled" });
    await expect(execution).rejects.toThrow();
    await expect(api.getJob(queued.id)).resolves.toMatchObject({ state: "cancelled" });
    let kinds: string[] = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      kinds = (await api.audit(undefined, 100)).events.map((event) => event.kind);
      if (kinds.includes("action_uncertain")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(kinds).toContain("action_uncertain");
  });

  it("propagates cancellation into an automatically approved protected action", async () => {
    config.automation = { ...AUTOMATION_POLICY_DEFAULTS, autoCommit: true };
    fixture.blockCommit = true;
    const api = await createApi();
    await api.refreshInbox();
    const queued = await api.executeIssue({ issueKey: "APP-1", requestId: "request-auto-cancel" });
    for (let attempt = 0; attempt < 100 && !fixture.commitStarted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fixture.commitStarted).toBe(true);
    await expect(api.cancelJob(queued.id)).resolves.toMatchObject({ state: "cancelled" });
    await expect(waitForState(api, queued.id, "cancelled")).resolves.toMatchObject({
      state: "cancelled",
    });
    let kinds: string[] = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      kinds = (await api.audit(undefined, 100)).events.map((event) => event.kind);
      if (kinds.includes("action_uncertain")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(kinds).toContain("action_uncertain");
  });

  it("enforces public API guards, idempotency ownership, and connection states", async () => {
    const api = await createApi();
    await expect(api.getJob("missing")).rejects.toThrow("Job not found");
    await expect(api.executeIssue({ issueKey: "APP-1" })).rejects.toThrow("Refresh");
    await expect(api.listPullRequests()).rejects.toThrow("Repository is required");

    config.jira.baseUrl = "";
    await expect(api.refreshInbox()).rejects.toThrow("Configure Jira");
    config.jira.baseUrl = "https://team.atlassian.net";
    await api.refreshInbox();
    const first = await api.executeIssue({ issueKey: "APP-1", requestId: "owned-request" });
    await expect(
      api.executeIssue({ issueKey: "APP-2", requestId: "owned-request" }),
    ).rejects.toThrow("another issue");
    await expect(
      api.executeAction(first.id, {
        approvalId: "missing",
        action: "commit",
        target: "branch",
        payload: undefined,
        worktreeHead: fixture.head,
      }),
    ).rejects.toThrow("payload");

    const originalJiraEmail = process.env.JIRA_EMAIL;
    const jiraTokenKey = ["JIRA", "API", "TOKEN"].join("_");
    const bitbucketPasswordKey = ["BITBUCKET", "APP", "PASSWORD"].join("_");
    const originalJiraToken = process.env[jiraTokenKey];
    const originalBitbucketUser = process.env.BITBUCKET_USERNAME;
    const originalBitbucketPassword = process.env[bitbucketPasswordKey];
    process.env.JIRA_EMAIL = "dev@example.test";
    process.env[jiraTokenKey] = "credential-placeholder";
    process.env.BITBUCKET_USERNAME = "dev";
    process.env[bitbucketPasswordKey] = "credential-placeholder";
    await expect(api.connections()).resolves.toMatchObject({
      jira: { authenticated: true },
      bitbucket: { authenticated: true },
    });
    if (originalJiraEmail === undefined) delete process.env.JIRA_EMAIL;
    else process.env.JIRA_EMAIL = originalJiraEmail;
    if (originalJiraToken === undefined) delete process.env[jiraTokenKey];
    else process.env[jiraTokenKey] = originalJiraToken;
    if (originalBitbucketUser === undefined) delete process.env.BITBUCKET_USERNAME;
    else process.env.BITBUCKET_USERNAME = originalBitbucketUser;
    if (originalBitbucketPassword === undefined) delete process.env[bitbucketPasswordKey];
    else process.env[bitbucketPasswordKey] = originalBitbucketPassword;

    config.bitbucket.workspace = "";
    await expect(api.listPullRequests("app")).rejects.toThrow("Configure Bitbucket");
  });

  it.each(["claude-code", "direct-api"] as const)(
    "runs the %s production backend path",
    async (kind) => {
      config.agentBackend =
        kind === "direct-api" ? { kind, provider: "anthropic" } : { kind, executable: "claude" };
      if (kind === "direct-api") await mkdir(fixture.worktreePath, { recursive: true });
      const api = await createApi();
      await api.refreshInbox();
      const queued = await api.executeIssue({ issueKey: "APP-1" });
      await waitForApproval(api, queued.id);
      expect(fixture.runnerCalls).toBe(kind === "claude-code" ? 1 : 0);
      if (kind === "direct-api") expect(fixture.modelInputs.length).toBeGreaterThan(0);
    },
  );

  it("records unsupported, no-change, runner-failure, and validation-failure outcomes", async () => {
    fixture.providerCredentials = false;
    fixture.issueType = "Task";
    const unsupportedApi = await createApi();
    await unsupportedApi.refreshInbox();
    const unsupported = await unsupportedApi.executeIssue({ issueKey: "APP-1" });
    await expect(waitForState(unsupportedApi, unsupported.id, "completed")).resolves.toMatchObject({
      outcome: "unsupported",
    });

    fixture.issueType = "Bug";
    fixture.artifactStatus = "";
    fixture.artifactDiff = "";
    const noChangeApi = await createApi();
    await noChangeApi.refreshInbox();
    const noChange = await noChangeApi.executeIssue({ issueKey: "APP-1" });
    await expect(waitForState(noChangeApi, noChange.id, "completed")).resolves.toMatchObject({
      outcome: "no_changes",
    });

    fixture.artifactStatus = " M src/parser.ts";
    fixture.artifactDiff = "diff";
    fixture.runnerStatus = "failed";
    const failedApi = await createApi();
    await failedApi.refreshInbox();
    const failed = await failedApi.executeIssue({ issueKey: "APP-1" });
    await expect(waitForState(failedApi, failed.id, "failed")).resolves.toMatchObject({
      execution: { status: "failed" },
    });

    fixture.runnerStatus = "succeeded";
    fixture.validationStatus = "failed";
    const validationApi = await createApi();
    await validationApi.refreshInbox();
    const validation = await validationApi.executeIssue({ issueKey: "APP-1" });
    await expect(
      waitForState(validationApi, validation.id, "validation_failed"),
    ).resolves.toMatchObject({
      execution: { status: "validation_failed" },
    });

    fixture.validationStatus = "passed";
    fixture.artifactDiff = `diff --git a/leak.ts b/leak.ts\n+TOKEN=${[
      "ghp",
      "AbCdEf0123456789AbCdEf0123456789AbCdEf",
    ].join("_")}\n`;
    const secretApi = await createApi();
    await secretApi.refreshInbox();
    const secret = await secretApi.executeIssue({ issueKey: "APP-1" });
    const blockedSecret = await waitForState(secretApi, secret.id, "validation_failed");
    expect(blockedSecret).toMatchObject({
      execution: {
        status: "validation_failed",
        validations: [
          {
            name: "secret_scan",
            status: "failed",
            output: expect.not.stringContaining("ghp_"),
          },
        ],
      },
    });
    expect(blockedSecret).not.toHaveProperty("pendingApproval");
  });
});
