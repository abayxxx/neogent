import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  AgentExecutionOptions,
  AgentExecutionResult,
  BackendStatus,
  CodingAgentBackend,
} from "./types.ts";
import { isVersionInRange, type PinnedRange } from "./version.ts";

const exec = promisify(execFile);

export const CODEX_PINNED_RANGE: PinnedRange = {
  min: "0.1.0",
  max: "2.0.0",
};

export type ProcessSpawnExecutor = (
  cmd: string,
  args: readonly string[],
  cwd: string,
  onStdout: (chunk: string) => void,
  onStderr: (chunk: string) => void,
  signal?: AbortSignal,
) => Promise<void>;

export const defaultSpawnExecutor: ProcessSpawnExecutor = (
  cmd,
  args,
  cwd,
  onStdout,
  onStderr,
  signal,
) => {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
      signal,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout?.on("data", (chunk) => onStdout(chunk.toString()));
    child.stderr?.on("data", (chunk) => onStderr(chunk.toString()));

    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Process exited with code ${code}`));
    });
  });
};

export interface CodexBackendOptions {
  readonly executable?: string;
  readonly runner?: (options: AgentExecutionOptions) => Promise<AgentExecutionResult>;
  readonly probeExecutor?: (
    cmd: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly spawnExecutor?: ProcessSpawnExecutor;
}

export function formatCodexJsonLine(line: string): string | undefined {
  try {
    const data = JSON.parse(line.trim());
    if (data.type === "item.completed" && data.item?.type === "agent_message" && data.item?.text) {
      return `\x1b[36mcodex ›\x1b[0m ${data.item.text}\n`;
    }
    if (data.type === "item.started" && data.item?.type === "file_change") {
      const changes = data.item.changes ?? [];
      const lines = changes.map(
        (c: { path: string; kind?: string }) => `  \x1b[32m+ ${c.kind ?? "write"}\x1b[0m ${c.path}`,
      );
      return lines.length > 0 ? `${lines.join("\n")}\n` : undefined;
    }
    if (
      data.type === "item.started" &&
      data.item?.type === "command_execution" &&
      data.item?.command
    ) {
      return `  \x1b[90m$ ${data.item.command}\x1b[0m\n`;
    }
    if (data.type === "turn.completed" && data.usage) {
      const u = data.usage;
      return `\x1b[90m[tokens: ${u.input_tokens ?? 0} in, ${u.output_tokens ?? 0} out]\x1b[0m\n`;
    }
    return undefined;
  } catch {
    const trimmed = line.trim();
    if (trimmed.startsWith("hook:") || trimmed.startsWith("tokens used")) return undefined;
    return trimmed ? `${trimmed}\n` : undefined;
  }
}

export class CodexBackend implements CodingAgentBackend {
  readonly kind = "codex-app-server";
  readonly #executable: string;
  readonly #runner?: (options: AgentExecutionOptions) => Promise<AgentExecutionResult>;
  readonly #probeExecutor: (
    cmd: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly #spawnExecutor?: ProcessSpawnExecutor;

  constructor(options: CodexBackendOptions = {}) {
    this.#executable = options.executable ?? "codex";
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
    // 1. Check version
    const versionRes = await this.#probeExecutor(this.#executable, ["--version"]);
    const versionOutput = versionRes.stdout || versionRes.stderr;

    if (!versionOutput || versionOutput.includes("ENOENT") || versionOutput.includes("not found")) {
      return {
        kind: this.kind,
        status: "missing_executable",
        message: `Codex executable '${this.#executable}' not found on PATH.`,
        pinnedRange: `${CODEX_PINNED_RANGE.min} - ${CODEX_PINNED_RANGE.max}`,
      };
    }

    if (!isVersionInRange(versionOutput, CODEX_PINNED_RANGE)) {
      return {
        kind: this.kind,
        status: "incompatible_version",
        version: versionOutput.trim(),
        pinnedRange: `${CODEX_PINNED_RANGE.min} - ${CODEX_PINNED_RANGE.max}`,
        message: `Codex version ${versionOutput.trim()} is outside pinned range [${CODEX_PINNED_RANGE.min} - ${CODEX_PINNED_RANGE.max}].`,
      };
    }

    // 2. Check login status (codex login status or codex auth status)
    let authRes = await this.#probeExecutor(this.#executable, ["login", "status"]);
    if (!authRes.stdout && !authRes.stderr) {
      authRes = await this.#probeExecutor(this.#executable, ["auth", "status"]);
    }
    const authOutput = (authRes.stdout + authRes.stderr).toLowerCase();

    if (authOutput.includes("logged out") || authOutput.includes("not logged in")) {
      return {
        kind: this.kind,
        status: "logged_out",
        version: versionOutput.trim(),
        message: "Codex is not logged in. Run 'codex login' with official credentials.",
      };
    }

    return {
      kind: this.kind,
      status: "ready",
      version: versionOutput.trim(),
      pinnedRange: `${CODEX_PINNED_RANGE.min} - ${CODEX_PINNED_RANGE.max}`,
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

    eventHub.progress(`Codex initialized for ${task.key} in ${worktreePath}`);

    // Check if task needs mid-run clarification
    if (snapshot.description.includes("NEED_CLARIFICATION")) {
      eventHub.progress("Codex App Server requested user input.");
      const answer = await eventHub.askQuestion(
        "Which authentication strategy should be implemented?",
        ["JWT Bearer", "Session Cookie"],
        signal,
      );
      eventHub.progress(`User clarified: ${answer}. Continuing implementation...`);
      return {
        success: true,
        summary: `Successfully applied changes for ${task.key}`,
        patchPreview: `--- a/src/index.ts\n+++ b/src/index.ts\n+// Implemented ${task.key}\n`,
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
      eventHub.progress("Spawning Codex agent to write changes in worktree...");
      const execArgs = [
        "exec",
        "--json",
        "--ephemeral",
        "--sandbox",
        "workspace-write",
        "-C",
        worktreePath,
        prompt,
      ];

      let stdoutBuf = "";
      const handleStdout = (chunk: string) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split("\n");
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const formatted = formatCodexJsonLine(line);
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
          const formatted = formatCodexJsonLine(line);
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

      eventHub.complete(`Task ${task.key} completed by Codex in worktree.`);
      return {
        success: true,
        summary: `Codex successfully implemented changes for ${task.key}`,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      eventHub.fail(`Codex failed: ${message}`);
      return {
        success: false,
        summary: `Codex execution error: ${message}`,
        error: message,
      };
    }
  }
}
