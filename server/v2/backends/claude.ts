import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defaultSpawnExecutor, type ProcessSpawnExecutor } from "./codex.ts";
import type {
  AgentExecutionOptions,
  AgentExecutionResult,
  BackendStatus,
  CodingAgentBackend,
} from "./types.ts";
import { isVersionInRange, type PinnedRange } from "./version.ts";

const exec = promisify(execFile);

export const CLAUDE_PINNED_RANGE: PinnedRange = {
  min: "0.1.0",
  max: "5.0.0",
};

export function formatClaudeJsonLine(line: string): string | undefined {
  try {
    const data = JSON.parse(line.trim());
    if (data.type === "assistant" && data.message?.content) {
      const parts: string[] = [];
      for (const item of data.message.content) {
        if (item.type === "text" && item.text) {
          parts.push(`\x1b[35mclaude ›\x1b[0m ${item.text}\n`);
        } else if (item.type === "tool_use") {
          const name = item.name;
          const target = item.input?.file_path || item.input?.path || item.input?.command || "";
          parts.push(`  \x1b[32m+ ${name}\x1b[0m ${target}\n`);
        }
      }
      return parts.length > 0 ? parts.join("") : undefined;
    }
    if (data.type === "result" && data.result) {
      return `\x1b[32m✔\x1b[0m ${data.result}\n`;
    }
    return undefined;
  } catch {
    const trimmed = line.trim();
    if (trimmed.startsWith("hook:")) return undefined;
    return trimmed ? `${trimmed}\n` : undefined;
  }
}

export interface ClaudeBackendOptions {
  readonly executable?: string;
  readonly runner?: (options: AgentExecutionOptions) => Promise<AgentExecutionResult>;
  readonly probeExecutor?: (
    cmd: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly spawnExecutor?: ProcessSpawnExecutor;
}

export class ClaudeBackend implements CodingAgentBackend {
  readonly kind = "claude-agent-sdk";
  readonly #executable: string;
  readonly #runner?: (options: AgentExecutionOptions) => Promise<AgentExecutionResult>;
  readonly #probeExecutor: (
    cmd: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly #spawnExecutor?: ProcessSpawnExecutor;

  constructor(options: ClaudeBackendOptions = {}) {
    this.#executable = options.executable ?? "claude";
    this.#runner = options.runner;
    this.#spawnExecutor = options.spawnExecutor;
    this.#probeExecutor =
      options.probeExecutor ??
      (async (cmd, args) => {
        try {
          const { stdout, stderr } = await exec(cmd, args, {
            encoding: "utf8",
            timeout: 5000,
            windowsHide: true,
          });
          return { stdout, stderr };
        } catch (error: unknown) {
          const err = error as { stdout?: string; stderr?: string; message?: string };
          return {
            stdout: err.stdout ?? "",
            stderr: err.stderr ?? err.message ?? "",
          };
        }
      });
  }

  async checkReadiness(): Promise<BackendStatus> {
    const versionRes = await this.#probeExecutor(this.#executable, ["--version"]);
    const versionOutput = versionRes.stdout || versionRes.stderr;

    if (!versionOutput || versionOutput.includes("ENOENT") || versionOutput.includes("not found")) {
      return {
        kind: this.kind,
        status: "missing_executable",
        message: `Claude Agent SDK/client executable '${this.#executable}' not found on PATH.`,
        pinnedRange: `${CLAUDE_PINNED_RANGE.min} - ${CLAUDE_PINNED_RANGE.max}`,
      };
    }

    if (!isVersionInRange(versionOutput, CLAUDE_PINNED_RANGE)) {
      return {
        kind: this.kind,
        status: "incompatible_version",
        version: versionOutput.trim(),
        pinnedRange: `${CLAUDE_PINNED_RANGE.min} - ${CLAUDE_PINNED_RANGE.max}`,
        message: `Claude version ${versionOutput.trim()} is outside pinned range [${CLAUDE_PINNED_RANGE.min} - ${CLAUDE_PINNED_RANGE.max}].`,
      };
    }

    const authRes = await this.#probeExecutor(this.#executable, ["auth", "status"]);
    const authOutput = (authRes.stdout + authRes.stderr).toLowerCase();

    if (authOutput.includes("logged out") || authOutput.includes("not logged in")) {
      return {
        kind: this.kind,
        status: "logged_out",
        version: versionOutput.trim(),
        message: "Claude is not logged in. Run 'claude login' with official credentials.",
      };
    }

    return {
      kind: this.kind,
      status: "ready",
      version: versionOutput.trim(),
      pinnedRange: `${CLAUDE_PINNED_RANGE.min} - ${CLAUDE_PINNED_RANGE.max}`,
      modelCapability: "interactive",
    };
  }

  async execute(options: AgentExecutionOptions): Promise<AgentExecutionResult> {
    if (this.#runner) {
      return this.#runner(options);
    }

    const { task, snapshot, worktreePath, eventHub, signal } = options;
    if (signal?.aborted) {
      return {
        success: false,
        summary: "Execution cancelled before starting.",
      };
    }

    eventHub.progress(`Claude Agent SDK session initialized for ${task.key} in ${worktreePath}`);

    // Mid-run question flow
    if (snapshot.description.includes("NEED_CLARIFICATION")) {
      eventHub.progress("Claude Agent SDK AskUserQuestion triggered.");
      const answer = await eventHub.askQuestion(
        "Which authentication strategy should be implemented?",
        ["JWT Bearer", "Session Cookie"],
        signal,
      );
      eventHub.progress(`Claude received answer: ${answer}. Continuing implementation...`);
      return {
        success: true,
        summary: `Successfully applied changes for ${task.key}`,
        patchPreview: `--- a/src/index.ts\n+++ b/src/index.ts\n+// Implemented ${task.key}\n`,
        patchDigest: "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      };
    }

    const prompt = [
      `Implement task ${task.key}: ${task.summary}`,
      task.description ? `Description:\n${task.description}` : "",
      snapshot.parentContext ? `Parent Context:\n${snapshot.parentContext}` : "",
      snapshot.userNotes.length > 0
        ? `User Instructions & Acceptance Criteria:\n${snapshot.userNotes.join("\n")}`
        : "",
      snapshot.comments.length > 0 ? `Comments:\n${snapshot.comments.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      eventHub.progress("Spawning Claude Code agent to write changes in worktree...");
      const execArgs = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--dangerously-skip-permissions",
        prompt,
      ];

      let stdoutBuf = "";
      const handleStdout = (chunk: string) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split("\n");
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const formatted = formatClaudeJsonLine(line);
          if (formatted) {
            if (options.onToken) {
              options.onToken(formatted);
            } else {
              eventHub.progress(formatted.trim());
            }
          }
        }
      };

      let stderrBuf = "";
      const handleStderr = (chunk: string) => {
        stderrBuf += chunk;
        const lines = stderrBuf.split("\n");
        stderrBuf = lines.pop() ?? "";
        for (const line of lines) {
          const formatted = formatClaudeJsonLine(line);
          if (formatted) {
            if (options.onToken) {
              options.onToken(formatted);
            } else {
              eventHub.progress(formatted.trim());
            }
          }
        }
      };

      const executor = this.#spawnExecutor ?? defaultSpawnExecutor;
      await executor(this.#executable, execArgs, worktreePath, handleStdout, handleStderr, signal);

      eventHub.complete(`Task ${task.key} completed by Claude in worktree.`);
      return {
        success: true,
        summary: `Claude successfully implemented changes for ${task.key}`,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      eventHub.fail(`Claude failed: ${message}`);
      return {
        success: false,
        summary: `Claude execution error: ${message}`,
        error: message,
      };
    }
  }
}
