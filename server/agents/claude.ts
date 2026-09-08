import { StructuredCliRunner } from "./process.ts";
import type { CodingRunner } from "./types.ts";

export interface ClaudeRunnerOptions {
  readonly executable: string;
  readonly worktree: string;
  readonly timeoutMs?: number;
  readonly outputBytes?: number;
}

const allowedTools = "Read,Edit,Write,Glob,Grep";
const disallowedTools = "Bash,WebFetch,WebSearch,Task,NotebookEdit,mcp__*";

export function createClaudeRunner(options: ClaudeRunnerOptions): CodingRunner {
  return new StructuredCliRunner({
    executable: options.executable,
    expectedWorktree: options.worktree,
    argv: [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--restricted",
      "--bare",
      "--permission-mode",
      "manual",
      "--permission-prompts",
      "none",
      "--tools",
      allowedTools,
      "--disallowedTools",
      disallowedTools,
    ],
    timeoutMs: options.timeoutMs ?? 30 * 60_000,
    outputBytes: options.outputBytes ?? 1024 * 1024,
  });
}
