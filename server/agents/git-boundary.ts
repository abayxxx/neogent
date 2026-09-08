import { runGit } from "../workspaces/git-process.ts";

type GitReader = (cwd: string, args: readonly string[]) => Promise<string>;

/**
 * Detect and rewind an unauthorized runner-created commit while preserving
 * the worktree/index file changes for review. Remote actions are separately
 * blocked by the runner sandbox and credential-free child environment.
 */
export async function enforceRunnerGitBoundary(
  worktree: string,
  expectedHead: string,
  git: GitReader = runGit,
): Promise<void> {
  const actualHead = (await git(worktree, ["rev-parse", "HEAD"])).trim();
  if (actualHead === expectedHead) return;
  await git(worktree, ["reset", "--mixed", expectedHead]);
  throw new Error(
    "The coding runner attempted an unauthorized Git commit; the branch was restored and its file changes were preserved.",
  );
}
