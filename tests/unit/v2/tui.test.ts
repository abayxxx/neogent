import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentEventHub } from "../../../server/v2/events.ts";
import { saveJiraBinding } from "../../../server/v2/jira-binding.ts";
import { NeogentTUI } from "../../../server/v2/tui.ts";

const exec = promisify(execFile);

describe("v2 Foreground TUI", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-tui-test-"));
    await exec("git", ["init", "-b", "main"], { cwd: tempDir });
    await exec("git", ["config", "user.name", "TUI Test"], { cwd: tempDir });
    await exec("git", ["config", "user.email", "tui@neogent.dev"], { cwd: tempDir });
    await exec("git", ["commit", "--allow-empty", "-m", "init"], { cwd: tempDir });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("initializes and renders startup banner with git context", async () => {
    const output = new PassThrough();
    let stdout = "";
    output.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    const tui = new NeogentTUI({ cwd: tempDir, output });
    await tui.initialize();
    tui.renderBanner();

    expect(stdout).toContain("NEOGENT v2 — TUI");
    expect(stdout).toContain(tempDir);
    expect(stdout).toContain("Branch:     main");
    expect(stdout).toContain("Checkout:   Clean");
    tui.cleanup();
  });

  it("dispatches /help and lists available commands", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const result = await tui.executeCommand("/help");
    expect(result).toContain("/connect");
    expect(result).toContain("/tasks");
    expect(result).toContain("/run");
    expect(result).toContain("/context");
    expect(result).toContain("/approve");
    expect(result).toContain("/reject");
    expect(result).toContain("/cancel");
    expect(result).toContain("/exit");
    tui.cleanup();
  });

  it("sets and displays Jira project binding via /binding", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const noBinding = await tui.executeCommand("/binding show");
    expect(noBinding).toContain("No Jira project binding configured");

    const setResult = await tui.executeCommand("/binding set PROJ CORE");
    expect(setResult).toContain("Explicit Jira project binding saved");

    const showResult = await tui.executeCommand("/binding show");
    expect(showResult).toContain("[PROJ, CORE]");
    tui.cleanup();
  });

  it("/run fails closed when issue is outside confirmed binding", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const blocked = await tui.executeCommand("/run UNBOUND-123");
    expect(blocked).toContain("Action blocked");
    expect(blocked).toContain("not in the confirmed allowed project keys");
    tui.cleanup();
  });

  it("/run starts successfully when issue matches binding on clean checkout", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    await tui.executeCommand("/context add Acceptance criteria: verified clear.");
    const started = await tui.executeCommand("/run PROJ-100");
    expect(started).toContain("Agent execution finished for PROJ-100");
    expect(tui.activeJob?.status).toBe("awaiting_approval");
    tui.cleanup();
  });

  it("handles context commands /context add and /context show", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const empty = await tui.executeCommand("/context show");
    expect(empty).toContain("No additional context attached");

    await tui.executeCommand("/context add Fix authentication cookie expiry");
    const withEntry = await tui.executeCommand("/context show");
    expect(withEntry).toContain("Fix authentication cookie expiry");
    tui.cleanup();
  });

  it("answers pending agent question via direct input", async () => {
    const eventHub = new AgentEventHub();
    const tui = new NeogentTUI({ cwd: tempDir, eventHub });
    await tui.initialize();

    const askPromise = eventHub.askQuestion("Which database driver?");
    expect(eventHub.hasPendingQuestion()).toBe(true);

    const answerResponse = await tui.executeCommand("pg-native");
    expect(answerResponse).toBe("Answer submitted to agent.");
    expect(await askPromise).toBe("pg-native");
    expect(eventHub.hasPendingQuestion()).toBe(false);
    tui.cleanup();
  });

  it("cancels active session or question on /cancel", async () => {
    const eventHub = new AgentEventHub();
    const tui = new NeogentTUI({ cwd: tempDir, eventHub });
    await tui.initialize();

    const askPromise = eventHub.askQuestion("Do you want to proceed?");
    expect(eventHub.hasPendingQuestion()).toBe(true);

    const cancelResult = await tui.executeCommand("/cancel user stopped");
    expect(cancelResult).toContain("Cancelled pending question");
    expect(eventHub.hasPendingQuestion()).toBe(false);
    await expect(askPromise).rejects.toThrow();
    tui.cleanup();
  });

  it("handles /connect commands for jira, bitbucket, agent, and status", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    // Direct configuration via /connect jira email token url
    const directJira = await tui.executeCommand(
      "/connect jira test@company.com my_token https://company.atlassian.net",
    );
    expect(directJira).toContain("Jira credentials configured in-memory");

    const jiraRes = await tui.executeCommand("/connect jira");
    expect(jiraRes).toContain("Jira Cloud connection");

    // Direct configuration via /connect bitbucket username password
    const directBb = await tui.executeCommand("/connect bitbucket bbuser bbpass");
    expect(directBb).toContain("Bitbucket credentials configured in-memory");

    const bbRes = await tui.executeCommand("/connect bitbucket");
    expect(bbRes).toContain("Bitbucket Cloud connection");

    const agentRes = await tui.executeCommand("/connect agent");
    expect(agentRes).toContain("Agent Backend");

    const statusRes = await tui.executeCommand("/connect status");
    expect(statusRes).toContain("Connection Status");

    // Reset env vars
    delete process.env.JIRA_EMAIL;
    delete process.env.JIRA_API_TOKEN;
    delete process.env.BITBUCKET_USERNAME;
    delete process.env.BITBUCKET_APP_PASSWORD;

    // Interactive wizard execution when credentials missing
    const wizardJira = await tui.executeCommand("/connect jira");
    expect(wizardJira).toContain("Jira connected for");

    const wizardBb = await tui.executeCommand("/connect bitbucket");
    expect(wizardBb).toContain("Bitbucket connected as");

    tui.cleanup();
  });

  it("handles /tasks and /refresh depending on binding configuration", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    expect(await tui.executeCommand("/tasks")).toContain("Cannot list tasks");
    expect(await tui.executeCommand("/refresh")).toContain("Cannot refresh tasks");

    await tui.executeCommand("/binding set PROJ");
    expect(await tui.executeCommand("/tasks")).toContain("No tasks loaded");
    expect(await tui.executeCommand("/refresh")).toContain("Missing credentials");
    tui.cleanup();
  });

  it("handles /approve and /reject states", async () => {
    const actionOverrides = {
      gitCommit: async () => "hash123",
      gitPush: async () => "pushed",
    };
    const tui = new NeogentTUI({ cwd: tempDir, actionOverrides });
    await tui.initialize();

    expect(await tui.executeCommand("/approve")).toContain("No active job");
    expect(await tui.executeCommand("/reject")).toContain("No active job");

    await tui.executeCommand("/binding set PROJ");
    await tui.executeCommand("/context add Acceptance criteria: Ready.");
    await tui.executeCommand("/run PROJ-1");
    expect(await tui.executeCommand("/approve")).toContain("Protected action 'commit' succeeded");
    expect(await tui.executeCommand("/reject")).toContain("Protected actions rejected");
    tui.cleanup();
  });

  it("cancels active job on /cancel when no question is pending", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    await tui.executeCommand("/binding set PROJ");
    await tui.executeCommand("/context add Acceptance criteria: Ready.");
    await tui.executeCommand("/run PROJ-2");
    const res = await tui.executeCommand("/cancel aborting job");
    expect(res).toContain("Cancelled active job PROJ-2");

    // Cancelling when nothing is active
    expect(await tui.executeCommand("/cancel")).toBe("No active job or question to cancel.");
    tui.cleanup();
  });

  it("handles /context file and unknown commands", async () => {
    const fs = await import("node:fs/promises");
    const docsDir = path.join(tempDir, "docs");
    await fs.mkdir(docsDir, { recursive: true });
    await fs.writeFile(path.join(docsDir, "spec.md"), "# Specs");

    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const fileRes = await tui.executeCommand("/context file docs/spec.md");
    expect(fileRes).toContain("Attached local context file: docs/spec.md");

    const unknownRes = await tui.executeCommand("/unknown");
    expect(unknownRes).toContain("Unknown command: /unknown");

    expect(await tui.executeCommand("")).toBe("");
    expect(await tui.executeCommand("/exit")).toBe("Exiting Neogent.");
    tui.cleanup();
  });

  it("renders streamed agent events to output", async () => {
    const output = new PassThrough();
    let text = "";
    output.on("data", (chunk) => {
      text += chunk.toString();
    });

    const eventHub = new AgentEventHub();
    const tui = new NeogentTUI({ cwd: tempDir, output, eventHub });
    await tui.initialize();

    eventHub.progress("Building dependencies");
    void eventHub.askQuestion("Which framework?", ["Next.js", "Remix"]);
    eventHub.fail("Build failed with code 1");
    eventHub.complete("Done", "diff --git a/a b/a\n+hello");

    expect(text).toContain("[agent progress] Building dependencies");
    expect(text).toContain("[agent question]");
    expect(text).toContain("Which framework?");
    expect(text).toContain("(1) Next.js");
    expect(text).toContain("(2) Remix");
    expect(text).toContain("[agent failure] Build failed with code 1");
    expect(text).toContain("[agent completion] Done");
    expect(text).toContain("--- Patch Preview ---");
    tui.cleanup();
  });

  it("exercises full interactive start() loop via stream input", async () => {
    const input = new PassThrough();
    const output = new PassThrough();

    const tui = new NeogentTUI({ cwd: tempDir, input, output });
    const runPromise = tui.start();

    input.write("/help\n");
    input.write("/binding show\n");
    input.write("/binding set\n");
    input.write("/binding unknown\n");
    input.write("/run\n");
    input.write("/context\n");
    input.write("/context add\n");
    input.write("/context file\n");
    input.write("/exit\n");

    await runPromise;

    expect(tui.gitContext).toBeDefined();
    expect(tui.eventHub).toBeDefined();
    tui.write("direct write test");
    tui.cleanup();
  });

  it("lists tasks and runs task by list number when tasks exist", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const initialTasks = [
      {
        id: "10001",
        key: "PROJ-101",
        summary: "Fix CORS issue",
        description:
          "Requirements: Fix Access-Control-Allow-Origin header.\nAcceptance Criteria: Preflight request returns 204.",
        issueType: "Bug",
        status: "In Progress",
        projectKey: "PROJ",
        components: ["api"],
        labels: ["security"],
        subtasks: [],
        comments: [],
      },
      {
        id: "10002",
        key: "PROJ-102",
        summary: "Add rate limiting",
        description: "Rate limit 100 req/min.",
        issueType: "Feature",
        status: "Open",
        projectKey: "PROJ",
        components: [],
        labels: [],
        subtasks: [],
        comments: [],
      },
    ];

    const tui = new NeogentTUI({ cwd: tempDir, initialTasks });
    await tui.initialize();

    const tasksList = await tui.executeCommand("/tasks");
    expect(tasksList).toContain("[1] PROJ-101: Fix CORS issue");
    expect(tasksList).toContain("[2] PROJ-102: Add rate limiting");

    const runRes = await tui.executeCommand("/run 1");
    expect(runRes).toContain("Agent execution finished for PROJ-101");
    expect(tui.activeJob?.status).toBe("awaiting_approval");
    tui.cleanup();
  });

  it("switches backends via /connect agent", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const codexRes = await tui.executeCommand("/connect agent codex");
    expect(codexRes).toContain("Agent Backend: codex-app-server");
    expect(tui.backend.kind).toBe("codex-app-server");

    const claudeRes = await tui.executeCommand("/connect agent claude");
    expect(claudeRes).toContain("Agent Backend: claude-agent-sdk");
    expect(tui.backend.kind).toBe("claude-agent-sdk");

    const routerRes = await tui.executeCommand("/connect agent 9router");
    expect(routerRes).toContain("Agent Backend: 9router");
    expect(tui.backend.kind).toBe("9router");
    tui.cleanup();
  });

  it("handles pre-run clarification when task lacks acceptance criteria", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const initialTasks = [
      {
        id: "10003",
        key: "PROJ-103",
        summary: "Bug fix",
        description: "Brief bug",
        issueType: "Bug",
        status: "Open",
        projectKey: "PROJ",
        components: [],
        labels: [],
        subtasks: [],
        comments: [],
      },
    ];

    const tui = new NeogentTUI({ cwd: tempDir, initialTasks });
    await tui.initialize();

    // 1. Run initiates pre-run clarification
    const runRes = await tui.executeCommand("/run 1");
    expect(runRes).toContain("awaiting_user_input");
    expect(tui.activeJob?.status).toBe("awaiting_user_input");
    expect(tui.eventHub.hasPendingQuestion()).toBe(true);

    // 2. User answers clarification directly without '/'
    const answerRes = await tui.executeCommand(
      "Acceptance criteria: Must validate input string before saving.",
    );
    expect(answerRes).toBe("Answer submitted to agent.");

    // Allow promise tick to resolve and update job
    await new Promise((r) => setTimeout(r, 10));
    expect(["running", "ready_for_review"]).toContain(tui.activeJob?.status);
    tui.cleanup();
  });

  it("refreshes Jira tasks using injected mock fetcher", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    process.env.JIRA_EMAIL = "test@jira.com";
    process.env.JIRA_API_TOKEN = "test-token";

    const mockFetcher = (async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          issues: [
            {
              id: "99",
              key: "PROJ-99",
              fields: {
                summary: "Refreshed live task",
                description: "Acceptance criteria: Done.",
                issuetype: { name: "Task" },
                status: { name: "To Do" },
                project: { key: "PROJ" },
              },
            },
          ],
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const tui = new NeogentTUI({ cwd: tempDir, jiraFetcher: mockFetcher });
    await tui.initialize();

    const refreshRes = await tui.executeCommand("/refresh");
    expect(refreshRes).toContain("Refreshed 1 task(s) from Jira");

    const tasksList = await tui.executeCommand("/tasks");
    expect(tasksList).toContain("[1] PROJ-99: Refreshed live task");
    tui.cleanup();

    delete process.env.JIRA_EMAIL;
    delete process.env.JIRA_API_TOKEN;
  });

  it("attaches local context file and shows context snapshot", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const fs = await import("node:fs/promises");
    await fs.writeFile(
      path.join(tempDir, "architecture.md"),
      "# Architecture\nUse layered design.",
    );

    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const fileRes = await tui.executeCommand("/context file architecture.md");
    expect(fileRes).toContain("Attached local context file: architecture.md");

    const showRes = await tui.executeCommand("/context show");
    expect(showRes).toContain("architecture.md");
    tui.cleanup();
  });

  it("blocks /run when repository checkout is dirty", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const fs = await import("node:fs/promises");
    await fs.writeFile(path.join(tempDir, "dirty-file.txt"), "modified");

    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const blocked = await tui.executeCommand("/run PROJ-1");
    expect(blocked).toContain("Action blocked: Active checkout is dirty");
    tui.cleanup();
  });

  it("steps through ordered protected action pipeline via /approve and /reject", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const calls: string[] = [];

    const actionOverrides = {
      gitCommit: async (_worktreePath: string, message: string) => {
        calls.push(`commit:${message}`);
        return "11223344";
      },
      gitPush: async (_worktreePath: string, branch: string) => {
        calls.push(`push:${branch}`);
        return `Pushed ${branch}`;
      },
      createPullRequest: async () => {
        calls.push("pr");
        return { id: 10, url: "https://bitbucket.org/ws/repo/pull-requests/10" };
      },
      commentJira: async (_ctx: unknown, message: string) => {
        calls.push(`comment:${message}`);
        return { id: "c-1" };
      },
      transitionJira: async () => {
        calls.push("transition");
      },
    };

    const initialTasks = [
      {
        id: "1",
        key: "PROJ-10",
        summary: "Pipeline Task",
        description: "Requirements:\nAcceptance Criteria: All checks pass.",
        issueType: "Feature",
        status: "Open",
        projectKey: "PROJ",
        components: [],
        labels: [],
        subtasks: [],
        comments: [],
      },
    ];

    const tui = new NeogentTUI({ cwd: tempDir, initialTasks, actionOverrides });
    await tui.initialize();

    const runRes = await tui.executeCommand("/run 1");
    expect(runRes).toContain("Agent execution finished for PROJ-10");
    expect(tui.activeJob?.status).toBe("awaiting_approval");

    // 1. Approve Commit
    const res1 = await tui.executeCommand("/approve");
    expect(res1).toContain("Protected action 'commit' succeeded");
    expect(res1).toContain("Next action: push");

    // 2. Approve Push
    const res2 = await tui.executeCommand("/approve");
    expect(res2).toContain("Protected action 'push' succeeded");
    expect(res2).toContain("Next action: create_pull_request");

    // 3. Approve PR
    const res3 = await tui.executeCommand("/approve");
    expect(res3).toContain("Protected action 'create_pull_request' succeeded");
    expect(res3).toContain("Next action: comment_jira");

    // 4. Approve Jira Comment
    const res4 = await tui.executeCommand("/approve");
    expect(res4).toContain("Protected action 'comment_jira' succeeded");
    expect(res4).toContain("Next action: transition_jira");

    // 5. Approve Jira Transition
    const res5 = await tui.executeCommand("/approve");
    expect(res5).toContain("All protected actions completed for PROJ-10");
    expect(tui.activeJob?.status).toBe("completed");

    // Approving again after completion
    expect(await tui.executeCommand("/approve")).toContain("No pending action to approve");
    expect(calls).toEqual([
      "commit:fix(PROJ-10): Pipeline Task",
      expect.stringContaining("push:neogent/proj-10-"),
      "pr",
      expect.stringContaining("comment"),
      "transition",
    ]);

    // Test action failure during approve
    const failTasks = [
      {
        ...initialTasks[0],
        id: "50",
        key: "PROJ-50",
      },
    ];
    const failingTui = new NeogentTUI({
      cwd: tempDir,
      initialTasks: failTasks,
      actionOverrides: {
        gitCommit: async () => {
          throw new Error("Lock held");
        },
      },
    });
    await failingTui.initialize();
    await failingTui.executeCommand("/run 1");
    const failRes = await failingTui.executeCommand("/approve");
    expect(failRes).toContain("Action 'commit' failed: Lock held");
    failingTui.cleanup();

    tui.cleanup();
  });

  it("handles /reject and recovery management (/recover show, resume, discard)", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const initialTasks = [
      {
        id: "2",
        key: "PROJ-20",
        summary: "Task to reject",
        description: "Requirements:\nAcceptance Criteria: Clear.",
        issueType: "Feature",
        status: "Open",
        projectKey: "PROJ",
        components: [],
        labels: [],
        subtasks: [],
        comments: [],
      },
    ];

    const tui = new NeogentTUI({ cwd: tempDir, initialTasks });
    await tui.initialize();

    await tui.executeCommand("/run 1");
    expect(tui.activeJob?.status).toBe("awaiting_approval");

    // Reject pipeline
    const rejectRes = await tui.executeCommand("/reject");
    expect(rejectRes).toContain("Protected actions rejected for PROJ-20");
    expect(tui.activeJob?.status).toBe("rejected");

    // Recover show
    const showRec = await tui.executeCommand("/recover show");
    expect(showRec).toContain("Preserved Worktree Recovery");
    expect(showRec).toContain("PROJ-20");

    // Recover resume
    const resumeRec = await tui.executeCommand("/recover resume");
    expect(resumeRec).toContain("Resumed session for PROJ-20");
    expect(tui.activeJob?.status).toBe("awaiting_approval");

    // Recover discard
    const discardRec = await tui.executeCommand("/recover discard");
    expect(discardRec).toContain("Discarded preserved worktree for PROJ-20");
    tui.cleanup();
  });

  it("handles non-secret v1 configuration preview and import", async () => {
    const fs = await import("node:fs/promises");
    const v1Path = path.join(tempDir, "v1.json");
    await fs.writeFile(
      v1Path,
      JSON.stringify({
        jira: { baseUrl: "https://test.atlassian.net" },
        mappings: [{ jiraProjectKey: "IMPORTED", jiraComponent: "frontend" }],
      }),
    );

    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    const previewRes = await tui.executeCommand(`/import v1 ${v1Path}`);
    expect(previewRes).toContain("Preview v1 Configuration Import");
    expect(previewRes).toContain("[IMPORTED]");

    const confirmRes = await tui.executeCommand("/import v1 confirm");
    expect(confirmRes).toContain("Imported non-secret v1 settings for projects [IMPORTED]");
    expect(tui.jiraBinding?.projectKeys).toEqual(["IMPORTED"]);
    tui.cleanup();
  });

  it("blocks run when secret scan detects sensitive keys in patch", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const awsToken = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const customBackend = {
      kind: "codex-app-server" as const,
      checkReadiness: async () => ({ kind: "codex-app-server" as const, status: "ready" as const }),
      execute: async () => ({
        success: true,
        summary: "Generated with secret",
        patchPreview: `+const AWS_KEY = '${awsToken}';`,
      }),
    };

    const initialTasks = [
      {
        id: "3",
        key: "PROJ-30",
        summary: "Task with secret",
        description: "Requirements:\nAcceptance Criteria: Test.",
        issueType: "Task",
        status: "Open",
        projectKey: "PROJ",
        components: [],
        labels: [],
        subtasks: [],
        comments: [],
      },
    ];

    const tui = new NeogentTUI({ cwd: tempDir, initialTasks, backend: customBackend });
    await tui.initialize();

    const runRes = await tui.executeCommand("/run 1");
    expect(runRes).toContain("Action blocked: Secret scan detected credentials in patch");
    tui.cleanup();
  });

  it("blocks run when worktree validation command fails", async () => {
    await saveJiraBinding(tempDir, { projectKeys: ["PROJ"] });
    const initialTasks = [
      {
        id: "4",
        key: "PROJ-40",
        summary: "Task failing checks",
        description: "Requirements:\nAcceptance Criteria: Test.",
        issueType: "Task",
        status: "Open",
        projectKey: "PROJ",
        components: [],
        labels: [],
        subtasks: [],
        comments: [],
      },
    ];

    const tui = new NeogentTUI({
      cwd: tempDir,
      initialTasks,
      validationCommands: ["false"], // 'false' exits with code 1
    });
    await tui.initialize();

    const runRes = await tui.executeCommand("/run 1");
    expect(runRes).toContain("Action blocked: Validation command failed [false]");
    tui.cleanup();
  });

  it("handles edge cases for /import and /recover", async () => {
    const tui = new NeogentTUI({ cwd: tempDir });
    await tui.initialize();

    // Import edge cases
    expect(await tui.executeCommand("/import v1 confirm")).toContain("No v1 import pending");
    expect(await tui.executeCommand("/import v1 /nonexistent/path.json")).toContain(
      "Failed to preview v1 config",
    );
    expect(await tui.executeCommand("/import other")).toContain("Usage: /import v1");

    const fs = await import("node:fs/promises");
    const noCompPath = path.join(tempDir, "v1-no-comp.json");
    await fs.writeFile(noCompPath, JSON.stringify({ mappings: [{ jiraProjectKey: "ONLYPROJ" }] }));
    const noCompRes = await tui.executeCommand(`/import v1 ${noCompPath}`);
    expect(noCompRes).toContain("[ONLYPROJ]");

    // Recover edge cases when no recovery exists
    expect(await tui.executeCommand("/recover show")).toContain(
      "No preserved worktree recovery found",
    );
    expect(await tui.executeCommand("/recover resume")).toContain(
      "No preserved worktree recovery to resume",
    );
    expect(await tui.executeCommand("/recover discard")).toContain(
      "No preserved worktree recovery to discard",
    );
    expect(await tui.executeCommand("/recover other")).toContain("Usage: /recover show");

    // Recover show with recovery lacking patchPreview
    const { saveWorktreeRecovery } = await import("../../../server/v2/worktree.ts");
    await saveWorktreeRecovery(tempDir, {
      issueKey: "PROJ-NOPATCH",
      branch: "b",
      worktreePath: "p",
      createdAt: "now",
      removeWorktree: ["git", "worktree", "remove", "p"],
      deleteBranch: ["git", "branch", "-d", "b"],
    });
    const noPatchShow = await tui.executeCommand("/recover show");
    expect(noPatchShow).toContain("PROJ-NOPATCH");
    expect(noPatchShow).not.toContain("Patch Preview:");

    // Test /diff command
    expect(await tui.executeCommand("/diff")).toContain("No active job");

    // Test interactive /run with no target on empty tasks
    await tui.executeCommand("/binding set PROJ");
    expect(await tui.executeCommand("/run")).toContain("No tasks loaded");

    tui.cleanup();
  });
});
