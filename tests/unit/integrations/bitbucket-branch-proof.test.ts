import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BranchDispatchRecord,
  createBranchProofVerifier,
} from "../../../server/integrations/bitbucket-branch-proof.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((entry) => rm(entry, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "neogent-bitbucket-proof-"));
  temporaryDirectories.push(root);
  const worktree = path.join(root, "app-6");
  await mkdir(worktree);
  const record: BranchDispatchRecord = {
    jobId: "job-6",
    issueKey: "APP-6",
    jobState: "awaiting_approval",
    workspace: "acme",
    repository: "widget",
    workspaceRoot: root,
    worktreePath: worktree,
    sourceBranch: "neogent/app-6",
  };
  const state = {
    record,
    head: "abcdef1234567890abcdef1234567890abcdef12",
    branch: record.sourceBranch,
    fetchRemote: "https://bitbucket.org/acme/widget.git",
    pushRemote: "https://bitbucket.org/acme/widget.git",
    pushUrl: false,
    rewrite: false,
  };
  const git = {
    run: vi.fn(async (_program: "git", args: readonly string[]) => {
      const joined = args.join(" ");
      if (joined === "rev-parse --show-toplevel")
        return { exitCode: 0, stdout: `${worktree}\n`, stderr: "" };
      if (joined === "symbolic-ref --short HEAD")
        return { exitCode: 0, stdout: `${state.branch}\n`, stderr: "" };
      if (joined === "rev-parse HEAD")
        return { exitCode: 0, stdout: `${state.head}\n`, stderr: "" };
      if (joined === "remote get-url --all origin")
        return { exitCode: 0, stdout: `${state.fetchRemote}\n`, stderr: "" };
      if (joined === "remote get-url --push --all origin")
        return { exitCode: 0, stdout: `${state.pushRemote}\n`, stderr: "" };
      if (joined === "config --local --name-only --null --list")
        return {
          exitCode: 0,
          stdout: state.pushUrl
            ? "remote.origin.pushurl\0"
            : state.rewrite
              ? "url.bad.pushInsteadOf\0"
              : "remote.origin.url\0",
          stderr: "",
        };
      return { exitCode: 1, stdout: "", stderr: "" };
    }),
  };
  const verifier = createBranchProofVerifier({ load: async () => state.record, git });
  return { verifier, state, git };
}

describe("Bitbucket branch proof verifier", () => {
  it("issues a process-local proof and rejects a forged plain object", async () => {
    const { verifier } = await fixture();
    const proof = await verifier.issue("job-6");
    await expect(verifier.verify(proof)).resolves.toEqual(proof);
    await expect(verifier.verify({ ...proof })).rejects.toThrow("invalid or stale");
  });

  it("fails closed when durable state, HEAD, branch, or effective remote changes", async () => {
    const { verifier, state } = await fixture();
    const proof = await verifier.issue("job-6");
    state.head = "1111111111111111111111111111111111111111";
    await expect(verifier.verify(proof)).rejects.toThrow("invalid or stale");
    state.head = proof.worktreeHead;
    state.branch = "evil";
    await expect(verifier.verify(proof)).rejects.toThrow("invalid or stale");
    state.branch = proof.sourceBranch;
    state.pushRemote = "https://bitbucket.org/acme/other.git";
    await expect(verifier.verify(proof)).rejects.toThrow("invalid or stale");
    state.pushRemote = state.fetchRemote;
    state.record = { ...state.record, jobState: "running" };
    await expect(verifier.verify(proof)).rejects.toThrow("invalid or stale");
  });

  it("rejects pushurl and pushInsteadOf configuration", async () => {
    const first = await fixture();
    first.state.pushUrl = true;
    await expect(first.verifier.issue("job-6")).rejects.toThrow("invalid or stale");
    const second = await fixture();
    second.state.rewrite = true;
    await expect(second.verifier.issue("job-6")).rejects.toThrow("invalid or stale");
  });

  it("accepts mapped SCP remotes and rejects missing records, paths, and malformed remotes", async () => {
    const scp = await fixture();
    scp.state.fetchRemote = "git@bitbucket.org:acme/widget.git";
    scp.state.pushRemote = scp.state.fetchRemote;
    await expect(scp.verifier.issue("job-6")).resolves.toMatchObject({
      effectiveRemote: scp.state.fetchRemote,
    });

    const missing = await fixture();
    const missingVerifier = createBranchProofVerifier({
      load: async () => undefined,
      git: missing.git,
    });
    await expect(missingVerifier.issue("missing")).rejects.toThrow("invalid or stale");

    const pathFailure = await fixture();
    pathFailure.state.record = {
      ...pathFailure.state.record,
      worktreePath: "/definitely/missing/neogent-worktree",
    };
    await expect(pathFailure.verifier.issue("job-6")).rejects.toThrow("invalid or stale");

    const malformed = await fixture();
    malformed.state.fetchRemote = "not a url";
    malformed.state.pushRemote = malformed.state.fetchRemote;
    await expect(malformed.verifier.issue("job-6")).rejects.toThrow("invalid or stale");
  });
});
