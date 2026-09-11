import { describe, expect, it } from "vitest";
import {
  type ActionContext,
  ActionPipelineError,
  executeProtectedAction,
  getNextPendingAction,
  PROTECTED_ACTION_ORDER,
  type ProtectedActionType,
} from "../../../server/v2/actions.ts";
import type { V2JiraTask } from "../../../server/v2/jira.ts";

describe("v2 Protected Actions Pipeline", () => {
  const dummyTask: V2JiraTask = {
    id: "1",
    key: "PROJ-101",
    projectKey: "PROJ",
    summary: "Fix SQL injection",
    description: "Scope and criteria verified.",
    issueType: "Bug",
    status: "Open",
    components: [],
    labels: [],
    subtasks: [],
    comments: [],
  };

  const context: ActionContext = {
    gitRoot: "/tmp/repo",
    worktreePath: "/tmp/repo/.neogent/worktrees/proj-101",
    branch: "neogent/proj-101-12345678",
    task: dummyTask,
    pullRequestUrl: "https://bitbucket.org/workspace/repo/pull-requests/42",
  };

  it("advances through strictly ordered action dependency sequence", () => {
    const completed: ProtectedActionType[] = [];

    for (const expectedAction of PROTECTED_ACTION_ORDER) {
      const next = getNextPendingAction(completed);
      expect(next).not.toBeNull();
      expect(next?.action).toBe(expectedAction);
      completed.push(expectedAction);
    }

    expect(getNextPendingAction(completed)).toBeNull();
  });

  it("executes each protected action in order with safe dispatchers", async () => {
    const calls: string[] = [];

    const overrides = {
      gitCommit: async (_worktreePath: string, message: string) => {
        calls.push(`commit:${message}`);
        return "c0ffee12";
      },
      gitPush: async (_worktreePath: string, branch: string) => {
        calls.push(`push:${branch}`);
        return `Pushed ${branch} to origin`;
      },
      createPullRequest: async (ctx: ActionContext) => {
        calls.push(`pr:${ctx.branch}`);
        return { id: 42, url: "https://bitbucket.org/workspace/repo/pull-requests/42" };
      },
      commentJira: async (ctx: ActionContext, message: string) => {
        calls.push(`comment:${ctx.task.key}:${message}`);
        return { id: "comm-1" };
      },
      transitionJira: async (ctx: ActionContext, transitionId: string) => {
        calls.push(`transition:${ctx.task.key}:${transitionId}`);
      },
    };

    // 1. Commit
    const resCommit = await executeProtectedAction("commit", context, overrides);
    expect(resCommit.success).toBe(true);
    expect(resCommit.detail).toContain("c0ffee12");

    // 2. Push
    const resPush = await executeProtectedAction("push", context, overrides);
    expect(resPush.success).toBe(true);
    expect(resPush.detail).toContain("Pushed");

    // 3. Create PR
    const resPr = await executeProtectedAction("create_pull_request", context, overrides);
    expect(resPr.success).toBe(true);
    expect(resPr.detail).toContain("Created Pull Request #42");

    // 4. Comment Jira
    const resComm = await executeProtectedAction("comment_jira", context, overrides);
    expect(resComm.success).toBe(true);
    expect(resComm.detail).toContain("Commented on Jira");

    // 5. Transition Jira
    const resTrans = await executeProtectedAction("transition_jira", context, overrides);
    expect(resTrans.success).toBe(true);
    expect(resTrans.detail).toContain("Transitioned Jira issue");

    expect(calls).toHaveLength(5);
  });

  it("executes default non-overridden actions safely", async () => {
    // Test default create_pull_request, comment_jira, transition_jira
    const prRes = await executeProtectedAction("create_pull_request", context);
    expect(prRes.success).toBe(true);
    expect(prRes.detail).toContain("Created Pull Request");

    const commRes = await executeProtectedAction("comment_jira", context);
    expect(commRes.success).toBe(true);
    expect(commRes.detail).toContain("Posted comment to PROJ-101");

    const transRes = await executeProtectedAction("transition_jira", context);
    expect(transRes.success).toBe(true);
    expect(transRes.detail).toContain("Transitioned Jira issue PROJ-101");

    // Commit and push against non-git path fails closed safely
    const failCommit = await executeProtectedAction("commit", {
      ...context,
      worktreePath: "/nonexistent",
    });
    expect(failCommit.success).toBe(false);
    expect(failCommit.error).toBeDefined();

    const failPush = await executeProtectedAction("push", {
      ...context,
      worktreePath: "/nonexistent",
    });
    expect(failPush.success).toBe(false);
    expect(failPush.error).toBeDefined();

    // Commit and push in a real git repository
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const gitDir = await mkdtemp(path.join(tmpdir(), "neogent-real-commit-"));
    const bareDir = await mkdtemp(path.join(tmpdir(), "neogent-bare-"));
    await exec("git", ["init", "--bare"], { cwd: bareDir });
    await exec("git", ["init", "-b", "main"], { cwd: gitDir });
    await exec("git", ["config", "user.name", "Test"], { cwd: gitDir });
    await exec("git", ["config", "user.email", "test@test.com"], { cwd: gitDir });
    await exec("git", ["remote", "add", "origin", bareDir], { cwd: gitDir });
    await writeFile(path.join(gitDir, "hello.txt"), "world\n");

    const realCommitRes = await executeProtectedAction("commit", {
      ...context,
      worktreePath: gitDir,
    });
    expect(realCommitRes.success).toBe(true);
    expect(realCommitRes.detail).toContain("Committed changes at");

    const realPushRes = await executeProtectedAction("push", {
      ...context,
      worktreePath: gitDir,
      branch: "main",
    });
    expect(realPushRes.success).toBe(true);
    expect(realPushRes.detail).toContain("Pushed branch main to origin");

    await rm(gitDir, { recursive: true, force: true });
    await rm(bareDir, { recursive: true, force: true });
  }, 20_000);

  it("fails closed on action errors without throwing unhandled exceptions", async () => {
    expect(new ActionPipelineError("pipeline failure").message).toBe("pipeline failure");

    const failingOverrides = {
      gitCommit: async () => {
        throw new Error("Git index lock present");
      },
      commentJira: async () => {
        throw new Error("Jira API comment error");
      },
      transitionJira: async () => {
        throw new Error("Jira API transition error");
      },
      createPullRequest: async () => {
        throw new Error("Bitbucket PR error");
      },
    };

    const result = await executeProtectedAction("commit", context, failingOverrides);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Git index lock present");

    const failPr = await executeProtectedAction("create_pull_request", context, failingOverrides);
    expect(failPr.success).toBe(false);
    expect(failPr.error).toContain("Bitbucket PR error");

    const failComm = await executeProtectedAction("comment_jira", context, failingOverrides);
    expect(failComm.success).toBe(false);
    expect(failComm.error).toContain("Jira API comment error");

    const failTrans = await executeProtectedAction("transition_jira", context, failingOverrides);
    expect(failTrans.success).toBe(false);
    expect(failTrans.error).toContain("Jira API transition error");
  });
});
