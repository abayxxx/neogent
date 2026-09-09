import { expect, test } from "@playwright/test";

test("homepage renders the product shell", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "neogent" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Settings|Close settings/ })).toBeVisible();
});

test("agent workspace keeps automation manual and existing pull requests read-only", async ({
  page,
}) => {
  const config = {
    version: 2,
    roots: ["/tmp/repos"],
    emails: ["dev@example.com"],
    provider: "anthropic",
    model: "model",
    baseUrl: "",
    excludeRepos: [],
    excludePaths: [],
    language: "en",
    scanDepth: 2,
    allBranches: true,
    reportStyle: "",
    jira: { baseUrl: "https://team.atlassian.net", jql: "assignee = currentUser()" },
    bitbucket: { baseUrl: "https://api.bitbucket.org/2.0", workspace: "team" },
    mappings: [],
    automation: {
      autoCommit: false,
      autoPush: false,
      autoCreatePullRequest: false,
      autoCommentJira: false,
      autoTransitionJira: false,
    },
    agentBackend: { kind: "codex-cli", executable: "codex" },
  };
  const jobDto = {
    id: "job-1",
    issueKey: "APP-1",
    state: "awaiting_approval",
    classification: { kind: "bug", reason: "Issue type is Bug", confidence: 1 },
    execution: {
      backend: "codex-cli",
      status: "changes_ready",
      worktreeHead: "0123456789abcdef",
      patchDigest: `sha256:${"b".repeat(64)}`,
      patchPreview: "diff --git a/src/parser.ts b/src/parser.ts\n+return parsed;\n",
      patchTruncated: false,
      summary: "Parser implementation is ready for review.",
      validations: [
        {
          name: "test",
          status: "passed",
          exitCode: 0,
          output: "12 tests passed",
          durationMs: 120,
        },
      ],
      recovery: {
        removeWorktree: ["git", "worktree", "remove", "/tmp/neogent worktree;touch marker"],
        deleteBranch: ["git", "branch", "-d", "neogent/app-1"],
        note: "Inspect the preserved patch before manual cleanup.",
      },
    },
    completedActions: [],
    pendingApproval: {
      id: "approval-1",
      jobId: "job-1",
      action: "commit",
      target: "neogent/app-1",
      payload: { message: "APP-1: fix parser", patchDigest: `sha256:${"b".repeat(64)}` },
      payloadDigest: `sha256:${"a".repeat(64)}`,
      worktreeHead: "0123456789abcdef",
      status: "pending",
      requestedAt: "2026-09-07T00:00:00.000Z",
    },
    transitions: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
  const mutations: string[] = [];
  let jiraReads = 0;
  let pullRequestReads = 0;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "POST") mutations.push(url.pathname);
    if (url.pathname === "/api/jira/inbox/refresh") jiraReads += 1;
    if (url.pathname === "/api/pull-requests") pullRequestReads += 1;
    const body =
      url.pathname === "/api/state"
        ? {
            config,
            suggestedRoots: [],
            hasApiKey: true,
            apiKeyEnv: "ANTHROPIC_API_KEY",
            providerLabel: "Anthropic",
            configured: true,
            requestToken: "browser-request-placeholder",
          }
        : url.pathname === "/api/scan"
          ? []
          : url.pathname === "/api/connections/status"
            ? {
                connections: {
                  jira: { configured: true, authenticated: true },
                  bitbucket: { configured: true, authenticated: true },
                  agent: {
                    kind: "codex-cli",
                    executable: "codex",
                    status: "authenticated",
                    version: "0.153.2",
                  },
                },
              }
            : url.pathname === "/api/audit"
              ? { events: [] }
              : url.pathname === "/api/jira/inbox/refresh"
                ? {
                    issues: [
                      {
                        id: "1",
                        key: "APP-1",
                        projectKey: "APP",
                        summary: "Fix parser",
                        description: "untrusted",
                        issueType: "Bug",
                        status: "Open",
                        components: [],
                        labels: [],
                        updatedAt: "2026-09-07T00:00:00.000Z",
                        browseUrl: "https://team.atlassian.net/browse/APP-1",
                      },
                    ],
                  }
                : url.pathname === "/api/jobs/execute"
                  ? { job: jobDto }
                  : url.pathname === "/api/jobs/job-1"
                    ? { job: jobDto }
                    : url.pathname === "/api/pull-requests"
                      ? {
                          pullRequests: [
                            {
                              id: 7,
                              title: "Safe PR",
                              description: "",
                              state: "OPEN",
                              author: "Dev",
                              sourceBranch: "fix",
                              destinationBranch: "main",
                              repository: { workspace: "team", slug: "repo" },
                              links: { html: "https://bitbucket.org/team/repo/pull-requests/7" },
                              createdAt: "2026-09-07T00:00:00.000Z",
                              updatedAt: "2026-09-07T00:00:00.000Z",
                            },
                          ],
                        }
                      : url.pathname === "/api/pull-requests/digest"
                        ? {
                            digest: {
                              preview: "<script>window.hacked=true</script>",
                              modelInput: "<script>window.hacked=true</script>",
                              byteLength: 43,
                              truncated: false,
                            },
                          }
                        : url.pathname === "/api/pull-requests/summary"
                          ? {
                              summary: {
                                markdown: "## Purpose\n<script>window.hacked=true</script>",
                              },
                            }
                          : { config };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });

  await page.clock.install();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "neogent" })).toBeVisible();
  await page.getByRole("button", { name: "Agent workspace" }).click();
  await expect(page.getByRole("heading", { name: "Automation policy" })).toBeVisible();
  for (const [, label] of [
    ["autoCommit", "Commit changes"],
    ["autoPush", "Push branch"],
    ["autoCreatePullRequest", "Create pull request"],
    ["autoCommentJira", "Comment on Jira"],
    ["autoTransitionJira", "Transition Jira issue"],
  ]) {
    await expect(page.getByRole("checkbox", { name: label })).not.toBeChecked();
  }

  await page.getByRole("button", { name: "Refresh inbox" }).click();
  await page.getByRole("button", { name: "Classify & run" }).click();
  await expect(page.getByRole("heading", { name: /Job review/ })).toBeVisible();
  await expect(page.getByText("Payload digest")).toBeVisible();
  await expect(page.getByText("Patch preview")).toBeVisible();
  await expect(page.getByText("+return parsed;", { exact: false })).toBeVisible();
  await page.getByText("test: passed").click();
  await expect(page.getByText("12 tests passed")).toBeVisible();
  await expect(page.getByText("Recovery and cleanup", { exact: true })).toBeVisible();
  await page.getByText("Recovery and cleanup", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Copy cleanup commands" })).toBeVisible();
  await expect(
    page.getByText("'git' 'worktree' 'remove' '/tmp/neogent worktree;touch marker'", {
      exact: false,
    }),
  ).toBeVisible();

  await page.getByLabel("Bitbucket repository slug").fill("repo");
  await page.getByRole("button", { name: "Load pull requests" }).click();
  await page.getByRole("button", { name: "Preview model payload" }).click();
  await page.getByRole("button", { name: "Summarize" }).click();
  expect(await page.evaluate(() => Reflect.get(window, "hacked"))).toBeUndefined();
  await expect(
    page.locator(".markdown").getByText("<script>window.hacked=true</script>"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /merge|approve pull request|decline/i }),
  ).toHaveCount(0);
  expect(mutations).not.toContain("/api/pull-requests/repo/7/merge");
  await expect(page.locator("body")).not.toContainText("CLI_SECRET_SENTINEL");

  const jiraReadsBeforePoll = jiraReads;
  const pullRequestReadsBeforePoll = pullRequestReads;
  await page.clock.fastForward(60_000);
  await expect.poll(() => jiraReads).toBeGreaterThan(jiraReadsBeforePoll);
  await expect.poll(() => pullRequestReads).toBeGreaterThan(pullRequestReadsBeforePoll);

  await page.screenshot({
    path: "docs/evidence/task-10-pr-summary.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.screenshot({
    path: "docs/evidence/task-12-agent-workspace-desktop.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: "docs/evidence/task-12-agent-workspace-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({
    path: "docs/evidence/task-12-agent-workspace-dark.png",
    fullPage: true,
    animations: "disabled",
  });
});
