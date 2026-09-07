import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { capUtf8Output, redactValue } from "../jobs/redaction.ts";
import { createMinimalEnvironment } from "./environment.ts";
import { ValidationError } from "./errors.ts";
import {
  loadValidationManifest,
  resolveValidationCommand,
  validateManifestDigest,
} from "./manifest.ts";
import { containedRealpath, isContainedPath } from "./path-security.ts";
import { FifoQueue } from "./queue.ts";
import { MacOsSandbox, type ProcessSandbox } from "./sandbox.ts";
import type {
  ResolvedValidationCommand,
  ValidationHandle,
  ValidationManifest,
  ValidationResult,
  ValidationRunRequest,
  ValidationStatus,
} from "./types.ts";

export interface ValidationRunnerOptions {
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly outputBytes: number;
  readonly privateRoot?: string;
  readonly sandbox?: ProcessSandbox;
}

interface CollectedOutput {
  readonly text: string;
  readonly bytes: number;
  readonly truncated: boolean;
}

const KILL_GRACE_MS = 100;

class OutputCollector {
  readonly #decoder = new StringDecoder("utf8");
  readonly #limit: number;
  #text = "";
  #bytes = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  add(chunk: Buffer): void {
    this.#bytes += chunk.length;
    if (Buffer.byteLength(this.#text) <= this.#limit + 8_192)
      this.#text += this.#decoder.write(chunk);
  }

  finish(key: "stdout" | "stderr"): CollectedOutput {
    this.#text += this.#decoder.end();
    const redacted = redactValue(this.#text, key);
    const safe = typeof redacted === "string" ? redacted : "[REDACTED]";
    const capped = capUtf8Output(safe, this.#limit);
    return {
      text: capped.text,
      bytes: this.#bytes,
      truncated: this.#bytes > this.#limit || capped.truncated,
    };
  }
}

function now(): string {
  return new Date().toISOString();
}

function queuedCancellation(name: string, queuedAt: string): ValidationResult {
  return {
    name: name as ValidationResult["name"],
    program: null,
    argv: [],
    status: "cancelled",
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    queuedAt,
    startedAt: null,
    finishedAt: now(),
  };
}

function terminateGroup(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve();
  const processGroup = -child.pid;
  try {
    process.kill(processGroup, "SIGTERM");
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  return new Promise((resolve) => {
    setTimeout(() => {
      try {
        process.kill(processGroup, "SIGKILL");
      } catch {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      resolve();
    }, KILL_GRACE_MS);
  });
}

export class ValidationRunner {
  readonly #timeoutMs: number;
  readonly #outputBytes: number;
  readonly #privateRoot: string;
  readonly #sandbox: ProcessSandbox;
  readonly #queue: FifoQueue;

  constructor(options: ValidationRunnerOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
      throw new RangeError("Timeout must be positive.");
    if (!Number.isSafeInteger(options.outputBytes) || options.outputBytes < 1)
      throw new RangeError("Output cap must be positive.");
    this.#timeoutMs = options.timeoutMs;
    this.#outputBytes = options.outputBytes;
    this.#privateRoot = options.privateRoot ?? os.tmpdir();
    this.#sandbox = options.sandbox ?? new MacOsSandbox();
    this.#queue = new FifoQueue(options.concurrency);
  }

  snapshot(worktree: string, configuredNames?: readonly string[]): Promise<ValidationManifest> {
    return loadValidationManifest(worktree, configuredNames);
  }

  run(request: ValidationRunRequest): ValidationHandle {
    const queuedAt = now();
    const controller = new AbortController();
    const queued = this.#queue.enqueue(
      () => this.#execute(request, queuedAt, controller.signal),
      () => queuedCancellation(request.name, queuedAt),
    );
    const cancel = () => {
      if (!queued.cancel()) controller.abort();
    };
    request.signal?.addEventListener("abort", cancel, { once: true });
    if (request.signal?.aborted) cancel();
    return {
      result: queued.result.finally(() => request.signal?.removeEventListener("abort", cancel)),
      cancel,
    };
  }

  async #execute(
    request: ValidationRunRequest,
    queuedAt: string,
    signal: AbortSignal,
  ): Promise<ValidationResult> {
    const startedAt = now();
    const worktree = await realpath(request.worktree ?? request.manifest.root);
    const cwd = await containedRealpath(worktree, request.cwd, "Validation cwd");
    if (!isContainedPath(worktree, cwd))
      throw new ValidationError("path_escape", "Validation cwd is outside the worktree.");
    await validateManifestDigest(worktree, request.manifest.digest);
    let command: ResolvedValidationCommand;
    try {
      command = await resolveValidationCommand(worktree, request.manifest, request.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return this.#unavailable(request.name, queuedAt, startedAt);
      }
      throw error;
    }
    await mkdir(this.#privateRoot, { recursive: true, mode: 0o700 });
    const createdPrivateDirectory = await mkdtemp(
      path.join(this.#privateRoot, "neogent-validation-"),
    );
    const privateDirectory = await realpath(createdPrivateDirectory);
    const home = path.join(privateDirectory, "home");
    const temp = path.join(privateDirectory, "tmp");
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(temp, { mode: 0o700 })]);
    try {
      const invocation = await this.#sandbox.prepare({
        program: command.program,
        argv: command.argv,
        worktree,
        privateDirectory,
        runtimeDirectory: path.dirname(process.execPath),
      });
      const environment = createMinimalEnvironment({
        home,
        temp,
        executableDirectory: path.dirname(command.program),
        runtimeDirectory: path.dirname(process.execPath),
      });
      return await this.#spawn(
        invocation.program,
        invocation.argv,
        command.program,
        command.argv,
        command.name,
        cwd,
        environment,
        queuedAt,
        startedAt,
        signal,
      );
    } finally {
      await rm(privateDirectory, { force: true, recursive: true });
    }
  }

  #unavailable(name: string, queuedAt: string, startedAt: string): ValidationResult {
    return { ...queuedCancellation(name, queuedAt), status: "unavailable", startedAt };
  }

  #spawn(
    invocationProgram: string,
    invocationArgv: readonly string[],
    reportedProgram: string,
    reportedArgv: readonly string[],
    name: ValidationResult["name"],
    cwd: string,
    env: Readonly<NodeJS.ProcessEnv>,
    queuedAt: string,
    startedAt: string,
    cancellation: AbortSignal,
  ): Promise<ValidationResult> {
    return new Promise((resolve, reject) => {
      const stdout = new OutputCollector(this.#outputBytes);
      const stderr = new OutputCollector(this.#outputBytes);
      let outcome: Extract<ValidationStatus, "timed_out" | "cancelled"> | undefined;
      let termination: Promise<void> | undefined;
      const child = spawn(invocationProgram, [...invocationArgv], {
        cwd,
        env: { ...env },
        detached: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));
      const cancel = () => {
        outcome ??= "cancelled";
        termination ??= terminateGroup(child);
      };
      cancellation.addEventListener("abort", cancel, { once: true });
      if (cancellation.aborted) cancel();
      const timeout = setTimeout(() => {
        outcome ??= "timed_out";
        termination ??= terminateGroup(child);
      }, this.#timeoutMs);
      child.once("error", (error) => {
        clearTimeout(timeout);
        cancellation.removeEventListener("abort", cancel);
        reject(error);
      });
      child.once("close", async (exitCode, signal) => {
        clearTimeout(timeout);
        cancellation.removeEventListener("abort", cancel);
        // A successful command can still have backgrounded descendants. Always
        // terminate the detached process group before freeing the queue slot.
        termination ??= terminateGroup(child);
        await termination;
        const out = stdout.finish("stdout");
        const err = stderr.finish("stderr");
        resolve({
          name,
          program: reportedProgram,
          argv: reportedArgv,
          status: outcome ?? (exitCode === 0 ? "passed" : "failed"),
          exitCode,
          signal: signal as NodeJS.Signals | null,
          stdout: out.text,
          stderr: err.text,
          stdoutBytes: out.bytes,
          stderrBytes: err.bytes,
          stdoutTruncated: out.truncated,
          stderrTruncated: err.truncated,
          queuedAt,
          startedAt,
          finishedAt: now(),
        });
      });
    });
  }
}
