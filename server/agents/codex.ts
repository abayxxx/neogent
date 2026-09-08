import path from "node:path";
import { StructuredCliRunner } from "./process.ts";
import type { CodingRunner } from "./types.ts";

export interface CodexRunnerOptions {
  readonly executable: string;
  readonly worktree: string;
  readonly timeoutMs?: number;
  readonly outputBytes?: number;
}

export function createCodexRunner(options: CodexRunnerOptions): CodingRunner {
  if (path.resolve(options.worktree) !== options.worktree)
    throw new Error("The Codex worktree must be an absolute canonical path.");
  return new StructuredCliRunner({
    executable: options.executable,
    expectedWorktree: options.worktree,
    argv: [
      "exec",
      "--json",
      "--ephemeral",
      "--sandbox",
      "workspace-write",
      "--ignore-user-config",
      "--ignore-rules",
      "-c",
      "sandbox_workspace_write.network_access=false",
      "-C",
      options.worktree,
      "-",
    ],
    timeoutMs: options.timeoutMs ?? 30 * 60_000,
    outputBytes: options.outputBytes ?? 1024 * 1024,
  });
}
