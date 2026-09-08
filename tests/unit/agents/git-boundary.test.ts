import { describe, expect, it, vi } from "vitest";
import { enforceRunnerGitBoundary } from "../../../server/agents/git-boundary.ts";

describe("coding runner Git boundary", () => {
  it("accepts an unchanged HEAD without a write", async () => {
    const git = vi.fn(async () => "a".repeat(40));
    await enforceRunnerGitBoundary("/worktree", "a".repeat(40), git);
    expect(git).toHaveBeenCalledOnce();
  });

  it("rewinds an injected commit while preserving file changes through mixed reset", async () => {
    const git = vi
      .fn<(cwd: string, args: readonly string[]) => Promise<string>>()
      .mockResolvedValueOnce("b".repeat(40))
      .mockResolvedValueOnce("");
    await expect(enforceRunnerGitBoundary("/worktree", "a".repeat(40), git)).rejects.toThrow(
      "unauthorized Git commit",
    );
    expect(git).toHaveBeenLastCalledWith("/worktree", ["reset", "--mixed", "a".repeat(40)]);
  });
});
