import { type ChildProcess, spawn } from "node:child_process";
import { access, constants, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { capUtf8Output, redactValue } from "../jobs/redaction.ts";
import { serializeCodingIssueManifest } from "./manifest.ts";
import type { AgentProcessResult, AgentProgressEvent, CodingRunRequest } from "./types.ts";

const eventSchema = z
  .object({
    type: z.string().trim().min(1).max(100),
    message: z.string().max(4_096).optional(),
  })
  .passthrough();

const KILL_GRACE_MS = 100;

interface ProcessOptions {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly expectedWorktree?: string;
  readonly timeoutMs: number;
  readonly outputBytes: number;
}

class BoundedOutput {
  readonly #decoder = new StringDecoder("utf8");
  readonly #maximum: number;
  #value = "";
  #bytes = 0;

  constructor(maximum: number) {
    this.#maximum = maximum;
  }

  add(chunk: Buffer): void {
    this.#bytes += chunk.length;
    if (Buffer.byteLength(this.#value, "utf8") <= this.#maximum + 8_192)
      this.#value += this.#decoder.write(chunk);
  }

  finish(key: string): {
    readonly text: string;
    readonly bytes: number;
    readonly truncated: boolean;
  } {
    this.#value += this.#decoder.end();
    const redacted = redactValue(this.#value, key);
    const safe = typeof redacted === "string" ? redacted : "[REDACTED]";
    const capped = capUtf8Output(safe, this.#maximum);
    return {
      text: capped.text,
      bytes: this.#bytes,
      truncated: capped.truncated || this.#bytes > this.#maximum,
    };
  }
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {}
  // Also signal the direct child. This closes a platform race where creating the
  // detached process group lags behind spawn even though the group signal succeeds.
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
}

function terminateProcessGroup(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve();
  signalProcessTree(child, "SIGTERM");
  return new Promise((resolve) => {
    setTimeout(() => {
      signalProcessTree(child, "SIGKILL");
      resolve();
    }, KILL_GRACE_MS);
  });
}

function agentEnvironment(): Readonly<NodeJS.ProcessEnv> {
  return Object.freeze({
    HOME: process.env.HOME,
    LANG: /^[A-Za-z0-9_.@-]{1,64}$/.test(process.env.LANG ?? "") ? process.env.LANG : "C.UTF-8",
    LC_ALL: "C",
    NO_COLOR: "1",
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    TMPDIR: process.env.TMPDIR ?? "/tmp",
  });
}

export async function resolveTrustedExecutable(candidate: string): Promise<string> {
  const candidates = path.isAbsolute(candidate)
    ? [candidate]
    : /^[A-Za-z0-9._-]{1,128}$/u.test(candidate)
      ? (process.env.PATH ?? "/usr/bin:/bin")
          .split(path.delimiter)
          .filter((directory) => path.isAbsolute(directory))
          .map((directory) => path.join(directory, candidate))
      : [];
  let resolved: string | undefined;
  for (const executable of candidates) {
    try {
      resolved = await realpath(executable);
      const stats = await lstat(resolved);
      if (stats.isFile()) break;
      resolved = undefined;
    } catch {
      resolved = undefined;
    }
  }
  if (resolved === undefined) {
    throw Object.assign(
      new Error("The coding runner executable could not be resolved to a regular file."),
      { code: "ENOENT" },
    );
  }
  await access(resolved, constants.X_OK);
  return resolved;
}

export async function resolveExactWorktree(candidate: string): Promise<string> {
  const absolute = path.resolve(candidate);
  const stats = await lstat(absolute);
  const resolved = await realpath(absolute);
  if (!stats.isDirectory() || stats.isSymbolicLink() || resolved !== absolute)
    throw new Error("The coding runner requires an exact, non-symlinked worktree path.");
  return resolved;
}

function parseEvents(output: string): readonly AgentProgressEvent[] | undefined {
  const lines = output.split(/\r?\n/u).filter((line) => line.trim() !== "");
  if (lines.length === 0) return undefined;
  const events: AgentProgressEvent[] = [];
  for (const line of lines) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      return undefined;
    }
    const parsed = eventSchema.safeParse(decoded);
    if (!parsed.success) return undefined;
    events.push({
      type:
        parsed.data.type === "error"
          ? "error"
          : parsed.data.type === "result"
            ? "result"
            : "progress",
      message: parsed.data.message ?? parsed.data.type,
    });
  }
  return events;
}

export class StructuredCliRunner {
  readonly #options: ProcessOptions;

  constructor(options: ProcessOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
      throw new RangeError("Agent timeout must be positive.");
    if (!Number.isSafeInteger(options.outputBytes) || options.outputBytes < 1)
      throw new RangeError("Agent output cap must be positive.");
    this.#options = Object.freeze({ ...options, argv: Object.freeze([...options.argv]) });
  }

  async run(request: CodingRunRequest): Promise<AgentProcessResult> {
    const worktree = await resolveExactWorktree(request.worktree);
    const executable = await resolveTrustedExecutable(this.#options.executable);
    if (
      this.#options.expectedWorktree !== undefined &&
      (await resolveExactWorktree(this.#options.expectedWorktree)) !== worktree
    )
      throw new Error("The coding runner worktree does not match the requested worktree.");
    const input = serializeCodingIssueManifest(request.manifest);
    return new Promise((resolve, reject) => {
      const stdout = new BoundedOutput(this.#options.outputBytes);
      const stderr = new BoundedOutput(this.#options.outputBytes);
      let outcome: "cancelled" | "timed_out" | undefined;
      let termination: Promise<void> | undefined;
      let settled = false;
      const child = spawn(executable, [...this.#options.argv], {
        cwd: worktree,
        detached: true,
        env: { ...agentEnvironment() },
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));
      child.stdin?.end(input);
      const cancel = () => {
        outcome ??= "cancelled";
        termination ??= terminateProcessGroup(child);
      };
      request.signal?.addEventListener("abort", cancel, { once: true });
      if (request.signal?.aborted) cancel();
      const timeout = setTimeout(() => {
        outcome ??= "timed_out";
        termination ??= terminateProcessGroup(child);
      }, this.#options.timeoutMs);
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        request.signal?.removeEventListener("abort", cancel);
        reject(error);
      });
      child.once("close", async (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        request.signal?.removeEventListener("abort", cancel);
        termination ??= terminateProcessGroup(child);
        await termination;
        const out = stdout.finish("agent_stdout");
        const err = stderr.finish("agent_stderr");
        const events = parseEvents(out.text);
        const hasErrorEvent = events?.some((event) => event.type === "error") ?? false;
        resolve({
          status:
            outcome ??
            (exitCode === 0 && events !== undefined && !hasErrorEvent ? "succeeded" : "failed"),
          exitCode,
          signal,
          events: events ?? [],
          stdout: out.text,
          stderr: err.text,
          stdoutBytes: out.bytes,
          stderrBytes: err.bytes,
          outputTruncated: out.truncated || err.truncated,
        });
      });
    });
  }
}
