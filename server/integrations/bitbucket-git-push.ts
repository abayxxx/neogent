import { spawn } from "node:child_process";
import { capUtf8Output, redactValue } from "../jobs/redaction.ts";
import type { GitArgumentRunner } from "./bitbucket-actions.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

function minimalEnvironment(): NodeJS.ProcessEnv {
  return {
    GIT_ASKPASS: "",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
    LC_ALL: "C",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    SSH_ASKPASS: "",
  };
}

interface CapturedOutput {
  readonly chunks: Buffer[];
  bytes: number;
}

function appendCapped(output: CapturedOutput, chunk: Buffer): void {
  const remaining = MAX_OUTPUT_BYTES - output.bytes;
  if (remaining <= 0) return;
  const captured = chunk.subarray(0, remaining);
  output.chunks.push(captured);
  output.bytes += captured.byteLength;
}

function safeOutput(output: CapturedOutput): string {
  const raw = Buffer.concat(output.chunks, output.bytes).toString("utf8");
  const redacted = redactValue(raw, "gitOutput");
  return capUtf8Output(typeof redacted === "string" ? redacted : "[REDACTED]", MAX_OUTPUT_BYTES)
    .text;
}

function boundedTimeout(value: number | undefined): number {
  if (!Number.isSafeInteger(value) || (value ?? 0) < 1) return DEFAULT_TIMEOUT_MS;
  return Math.min(value as number, MAX_TIMEOUT_MS);
}

function terminateProcessGroup(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Fall back when the child exited between observation and termination.
    }
  }
  child.kill("SIGKILL");
}

export function createRestrictedGitPushRunner(): GitArgumentRunner {
  const runner: GitArgumentRunner = {
    run: (program, args, options) =>
      new Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>(
        (resolve, reject) => {
          if (options.signal?.aborted) {
            reject(new DOMException("The Git push was cancelled.", "AbortError"));
            return;
          }
          const child = spawn(program, [...args], {
            cwd: options.cwd,
            detached: process.platform !== "win32",
            env: minimalEnvironment(),
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          const stdout: CapturedOutput = { chunks: [], bytes: 0 };
          const stderr: CapturedOutput = { chunks: [], bytes: 0 };
          let cancelled = false;
          const terminate = () => {
            cancelled = true;
            terminateProcessGroup(child);
          };
          options.signal?.addEventListener("abort", terminate, { once: true });
          const timer = setTimeout(terminate, boundedTimeout(options.timeoutMs));
          child.stdout?.on("data", (chunk: Buffer) => appendCapped(stdout, chunk));
          child.stderr?.on("data", (chunk: Buffer) => appendCapped(stderr, chunk));
          child.once("error", (error) => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", terminate);
            reject(error);
          });
          child.once("close", (code) => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", terminate);
            if (cancelled) {
              reject(new DOMException("The Git push was cancelled or timed out.", "AbortError"));
              return;
            }
            resolve({
              exitCode: code ?? 1,
              stdout: safeOutput(stdout),
              stderr: safeOutput(stderr),
            });
          });
        },
      ),
  };
  return Object.freeze(runner);
}
