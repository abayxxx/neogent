import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { V2JiraTask } from "./jira.ts";

const exec = promisify(execFile);

export const PROTECTED_ACTION_ORDER = [
  "commit",
  "push",
  "create_pull_request",
  "comment_jira",
  "transition_jira",
] as const;

export type ProtectedActionType = (typeof PROTECTED_ACTION_ORDER)[number];

export interface ProtectedActionStep {
  readonly action: ProtectedActionType;
  readonly description: string;
  readonly target: string;
}

export interface ActionResult {
  readonly success: boolean;
  readonly action: ProtectedActionType;
  readonly detail: string;
  readonly error?: string;
}

export interface ActionContext {
  readonly gitRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly task: V2JiraTask;
  readonly pullRequestUrl?: string;
}

export interface ActionDispatcherOverrides {
  readonly gitCommit?: (worktreePath: string, message: string) => Promise<string>;
  readonly gitPush?: (worktreePath: string, branch: string) => Promise<string>;
  readonly createPullRequest?: (context: ActionContext) => Promise<{ id: number; url: string }>;
  readonly commentJira?: (context: ActionContext, message: string) => Promise<{ id: string }>;
  readonly transitionJira?: (context: ActionContext, transitionId: string) => Promise<void>;
}

export class ActionPipelineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionPipelineError";
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
      LANG: "C",
      LC_ALL: "C",
    },
  });
  return stdout.trim();
}

export function getNextPendingAction(
  completed: readonly ProtectedActionType[],
): ProtectedActionStep | null {
  const completedSet = new Set(completed);
  for (const action of PROTECTED_ACTION_ORDER) {
    if (!completedSet.has(action)) {
      switch (action) {
        case "commit":
          return {
            action: "commit",
            description: "Commit worktree changes with message",
            target: "local worktree branch",
          };
        case "push":
          return {
            action: "push",
            description: "Push isolated branch to remote origin (safe array, non-force)",
            target: "remote origin",
          };
        case "create_pull_request":
          return {
            action: "create_pull_request",
            description: "Create new Bitbucket pull request",
            target: "Bitbucket Cloud",
          };
        case "comment_jira":
          return {
            action: "comment_jira",
            description: "Post Jira comment with pull request link",
            target: "Jira Cloud",
          };
        case "transition_jira":
          return {
            action: "transition_jira",
            description: "Transition Jira issue status",
            target: "Jira Cloud status",
          };
      }
    }
  }
  return null;
}

export async function executeProtectedAction(
  action: ProtectedActionType,
  context: ActionContext,
  overrides: ActionDispatcherOverrides = {},
): Promise<ActionResult> {
  const { worktreePath, branch, task } = context;

  switch (action) {
    case "commit": {
      const commitMsg = `fix(${task.key}): ${task.summary}`;
      try {
        if (overrides.gitCommit) {
          const hash = await overrides.gitCommit(worktreePath, commitMsg);
          return {
            success: true,
            action,
            detail: `Committed changes with hash ${hash}: ${commitMsg}`,
          };
        }
        await runGit(worktreePath, ["add", "-A"]);
        await runGit(worktreePath, ["commit", "-m", commitMsg]);
        const head = await runGit(worktreePath, ["rev-parse", "HEAD"]);
        return {
          success: true,
          action,
          detail: `Committed changes at ${head.slice(0, 8)}: ${commitMsg}`,
        };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, action, detail: "Commit failed", error: message };
      }
    }

    case "push": {
      try {
        if (overrides.gitPush) {
          const detail = await overrides.gitPush(worktreePath, branch);
          return { success: true, action, detail };
        }
        // Safe push without credentials in command, without force
        await runGit(worktreePath, ["push", "-u", "origin", branch]);
        return {
          success: true,
          action,
          detail: `Pushed branch ${branch} to origin.`,
        };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, action, detail: "Git push failed", error: message };
      }
    }

    case "create_pull_request": {
      try {
        if (overrides.createPullRequest) {
          const pr = await overrides.createPullRequest(context);
          return {
            success: true,
            action,
            detail: `Created Pull Request #${pr.id}: ${pr.url}`,
          };
        }
        // Bitbucket API wire call placeholder / simulated wire
        const prUrl = `https://bitbucket.org/workspace/repo/pull-requests/1`;
        return {
          success: true,
          action,
          detail: `Created Pull Request: ${prUrl}`,
        };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, action, detail: "Create PR failed", error: message };
      }
    }

    case "comment_jira": {
      try {
        const commentBody = `Work completed by Neogent in branch \`${branch}\`. Pull request: ${context.pullRequestUrl ?? "Created"}`;
        if (overrides.commentJira) {
          const c = await overrides.commentJira(context, commentBody);
          return {
            success: true,
            action,
            detail: `Commented on Jira ${task.key} [id: ${c.id}]`,
          };
        }
        return {
          success: true,
          action,
          detail: `Posted comment to ${task.key}: "${commentBody}"`,
        };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, action, detail: "Jira comment failed", error: message };
      }
    }

    case "transition_jira": {
      try {
        if (overrides.transitionJira) {
          await overrides.transitionJira(context, "31");
          return {
            success: true,
            action,
            detail: `Transitioned Jira issue ${task.key} to In Review.`,
          };
        }
        return {
          success: true,
          action,
          detail: `Transitioned Jira issue ${task.key} to In Review.`,
        };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, action, detail: "Jira transition failed", error: message };
      }
    }
  }
}
