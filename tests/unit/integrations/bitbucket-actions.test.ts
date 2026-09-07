import { describe, expect, it, vi } from "vitest";
import {
  createBitbucketActions,
  createBitbucketActionsForTesting,
  createCreatePullRequestBinding,
  createPushBinding,
} from "../../../server/integrations/bitbucket-actions.ts";
import { durablyAuthorize } from "../../support/protected-authorization.ts";

const proof = {
  schema: "neogent.completed-jira-branch.v2" as const,
  jobId: "job-1",
  issueKey: "APP-7",
  workspace: "acme",
  repository: "widget",
  worktreePath: "/tmp/worktree",
  worktreeHead: "abcdef1234567890abcdef1234567890abcdef12",
  sourceBranch: "neogent/app-7",
  effectiveRemote: "https://bitbucket.org/acme/widget.git",
};

function proofVerifier() {
  return {
    issue: vi.fn().mockResolvedValue(proof),
    verify: vi.fn(async (value: unknown) => {
      if (value !== proof) throw new Error("The completed Jira branch proof is invalid or stale.");
      return proof;
    }),
  };
}

describe("Bitbucket protected action boundary", () => {
  it("rejects malformed completed-job proof and extra existing PR identifiers", async () => {
    const git = { run: vi.fn() };
    const actions = createBitbucketActionsForTesting(
      { environment: validEnvironment, proofVerifier: proofVerifier() },
      { fetch: vi.fn<typeof fetch>(), apiOrigin: "http://127.0.0.1:45678", git },
    );
    const binding = createPushBinding("request-1", proof);

    await expect(actions.pushBranch({ ...proof }, {})).rejects.toThrow("proof is invalid or stale");
    await expect(
      actions.createPullRequest(
        { ...proof, pullRequestId: 42 },
        { title: "Fix APP-7", description: "", destinationBranch: "main" },
        {},
      ),
    ).rejects.toThrow("proof is invalid or stale");
    await expect(actions.pushBranch(proof, {})).rejects.toThrow("authorization");
    expect(binding.action).toBe("push");
    expect(git.run).not.toHaveBeenCalled();
  });

  it("uses safe git argument arrays without credentials or force options", async () => {
    const git = { run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" }) };
    const actions = createBitbucketActionsForTesting(
      { environment: validEnvironment, proofVerifier: proofVerifier() },
      { fetch: vi.fn<typeof fetch>(), apiOrigin: "http://127.0.0.1:45678", git },
    );
    const binding = createPushBinding("request-1", proof);
    const authorization = await durablyAuthorize(binding);

    await expect(actions.pushBranch(proof, authorization, "request-1")).resolves.toMatchObject({
      head: proof.worktreeHead,
      branch: proof.sourceBranch,
    });
    expect(git.run).toHaveBeenCalledWith(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "core.askPass=",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "protocol.ssh.allow=always",
        "push",
        "--porcelain",
        "--no-verify",
        proof.effectiveRemote,
        `${proof.worktreeHead}:refs/heads/${proof.sourceBranch}`,
      ],
      { cwd: proof.worktreePath, signal: undefined, timeoutMs: undefined },
    );
    const serialized = JSON.stringify(git.run.mock.calls);
    expect(serialized).not.toContain(validEnvironment.BITBUCKET_APP_PASSWORD);
    expect(serialized).not.toContain("--force");
  });

  it("constructs an exact create-PR binding without an existing PR identifier", () => {
    const input = { title: "Fix APP-7", description: "safe", destinationBranch: "main" };
    const binding = createCreatePullRequestBinding("request-2", proof, input);
    expect(binding.action).toBe("create_pull_request");
    expect(JSON.stringify(binding)).not.toContain("pullRequestId");
  });

  it("fails closed for invalid request ids, input, credentials, links, and git failures", async () => {
    expect(() =>
      createBitbucketActions({ environment: validEnvironment, proofVerifier: proofVerifier() }),
    ).not.toThrow();
    expect(() => createPushBinding("spaces are forbidden", proof)).toThrow("Request id is invalid");
    expect(() =>
      createCreatePullRequestBinding("request-2", proof, {
        title: "Fix APP-7",
        description: "",
        destinationBranch: "--force",
      }),
    ).toThrow("New pull request input is invalid");

    const failingGit = {
      run: vi.fn().mockResolvedValue({ exitCode: 1, stdout: "", stderr: "secret" }),
    };
    const actions = createBitbucketActionsForTesting(
      { environment: validEnvironment, proofVerifier: proofVerifier() },
      { fetch: vi.fn<typeof fetch>(), apiOrigin: "http://127.0.0.1:45678", git: failingGit },
    );
    const binding = createPushBinding("request-1", proof);
    const authorization = await durablyAuthorize(binding);
    await expect(actions.pushBranch(proof, authorization, "request-1")).rejects.toThrow(
      "Bitbucket branch push failed.",
    );
    expect(failingGit.run).toHaveBeenCalledTimes(1);
    await expect(actions.pushBranch(proof, authorization, "request-1")).rejects.toThrow(
      "authorization",
    );
    expect(failingGit.run).toHaveBeenCalledTimes(1);
  });
});

const validEnvironment = {
  BITBUCKET_USERNAME: "robot@example.test",
  BITBUCKET_APP_PASSWORD: "test-app-password",
};
