import { createHash } from "node:crypto";
import { z } from "zod";
import { consumeProtectedActionAuthorization } from "../integrations/authorization.ts";
import type { ProtectedActionDispatcher } from "../orchestration/action-executor.ts";
import { runGit } from "../workspaces/git-process.ts";

const payloadSchema = z
  .object({
    message: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((value) => !/[\r\n\0]/u.test(value)),
    patchDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();

export interface CommitArtifact {
  readonly branch: string;
  readonly head: string;
  readonly diff: string;
}

export interface GitCommitDependencies {
  readonly worktree: string;
  readonly capture: () => Promise<CommitArtifact>;
  readonly git?: (cwd: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;
}

function digest(diff: string): string {
  return `sha256:${createHash("sha256").update(diff).digest("hex")}`;
}

export function createGitCommitDispatcher(
  dependencies: GitCommitDependencies,
): ProtectedActionDispatcher {
  const git = dependencies.git ?? runGit;
  return {
    async dispatch(binding, authorization, signal) {
      signal?.throwIfAborted();
      if (binding.action !== "commit")
        throw new TypeError("Git commit dispatcher received another action.");
      const payload = payloadSchema.parse(binding.payload);
      const artifact = await dependencies.capture();
      signal?.throwIfAborted();
      if (
        artifact.branch !== binding.target ||
        artifact.head !== binding.worktreeHead ||
        digest(artifact.diff) !== payload.patchDigest
      ) {
        throw new Error("The worktree changed after approval.");
      }
      consumeProtectedActionAuthorization(authorization, binding);
      signal?.throwIfAborted();
      await git(dependencies.worktree, ["add", "--all"], signal);
      signal?.throwIfAborted();
      await git(
        dependencies.worktree,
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
          payload.message,
        ],
        signal,
      );
      signal?.throwIfAborted();
      const committedHead = (
        await git(dependencies.worktree, ["rev-parse", "HEAD"], signal)
      ).trim();
      if (!/^[0-9a-f]{40,64}$/u.test(committedHead) || committedHead === artifact.head) {
        throw new Error("Git did not create the expected commit.");
      }
      return { head: committedHead };
    },
  };
}
