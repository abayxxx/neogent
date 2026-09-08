import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createGitCommitDispatcher } from "../../../server/actions/git-commit.ts";
import type { ApprovalBinding } from "../../../server/jobs/approval.ts";
import { durablyAuthorize } from "../../support/protected-authorization.ts";

describe("protected Git commit dispatcher", () => {
  it("rejects stale artifacts before authorization or Git mutation", async () => {
    const git = vi.fn(async () => "");
    const binding: ApprovalBinding = {
      jobId: "job-1",
      requestId: "request-1",
      action: "commit",
      target: "neogent/app-1",
      payload: { message: "APP-1: fix", patchDigest: `sha256:${"a".repeat(64)}` },
      worktreeHead: "0".repeat(40),
    };
    const dispatcher = createGitCommitDispatcher({
      worktree: "/tmp/worktree",
      capture: async () => ({
        branch: binding.target,
        head: binding.worktreeHead,
        diff: "changed",
      }),
      git,
    });
    await expect(dispatcher.dispatch(binding, {})).rejects.toThrow("changed after approval");
    expect(git).not.toHaveBeenCalled();
  });

  it("consumes authorization, commits with hooks disabled, and verifies the new HEAD", async () => {
    const diff = "diff --git a/a.ts b/a.ts\n+safe\n";
    const binding: ApprovalBinding = {
      jobId: "job-commit",
      requestId: "request-commit",
      action: "commit",
      target: "neogent/app-1",
      payload: {
        message: "APP-1: fix",
        patchDigest: `sha256:${createHash("sha256").update(diff).digest("hex")}`,
      },
      worktreeHead: "0".repeat(40),
    };
    const git = vi.fn(async (_cwd: string, args: readonly string[]) =>
      args[0] === "rev-parse" ? "1".repeat(40) : "",
    );
    const dispatcher = createGitCommitDispatcher({
      worktree: "/tmp/worktree",
      capture: async () => ({ branch: binding.target, head: binding.worktreeHead, diff }),
      git,
    });
    await expect(
      dispatcher.dispatch(binding, await durablyAuthorize(binding), new AbortController().signal),
    ).resolves.toEqual({ head: "1".repeat(40) });
    expect(git.mock.calls.map(([, args]) => args)).toEqual([
      ["add", "--all"],
      [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=neogent",
        "-c",
        "user.email=neogent@localhost",
        "commit",
        "--no-verify",
        "-m",
        "APP-1: fix",
      ],
      ["rev-parse", "HEAD"],
    ]);
  });

  it("rejects another action, malformed payloads, and a missing new commit", async () => {
    const base: ApprovalBinding = {
      jobId: "job-invalid",
      requestId: "request-invalid",
      action: "push",
      target: "target",
      payload: {},
      worktreeHead: "0".repeat(40),
    };
    const dispatcher = createGitCommitDispatcher({
      worktree: "/tmp/worktree",
      capture: async () => ({ branch: "target", head: base.worktreeHead, diff: "" }),
      git: async (_cwd, args) => (args[0] === "rev-parse" ? base.worktreeHead : ""),
    });
    await expect(dispatcher.dispatch(base, {})).rejects.toThrow(TypeError);
    await expect(dispatcher.dispatch({ ...base, action: "commit" }, {})).rejects.toThrow();
    const valid: ApprovalBinding = {
      ...base,
      action: "commit",
      payload: {
        message: "APP-1: unchanged",
        patchDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
      },
    };
    await expect(dispatcher.dispatch(valid, await durablyAuthorize(valid))).rejects.toThrow(
      "expected commit",
    );
  });

  it("honors cancellation before inspecting or mutating the worktree", async () => {
    const capture = vi.fn(async () => ({ branch: "branch", head: "0".repeat(40), diff: "" }));
    const git = vi.fn(async () => "");
    const binding: ApprovalBinding = {
      jobId: "job-cancel",
      requestId: "request-cancel",
      action: "commit",
      target: "branch",
      payload: {
        message: "APP-1: cancel",
        patchDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
      },
      worktreeHead: "0".repeat(40),
    };
    const controller = new AbortController();
    controller.abort();
    const dispatcher = createGitCommitDispatcher({ worktree: "/tmp/worktree", capture, git });
    await expect(
      dispatcher.dispatch(binding, await durablyAuthorize(binding), controller.signal),
    ).rejects.toThrow(/abort/i);
    expect(capture).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });
});
