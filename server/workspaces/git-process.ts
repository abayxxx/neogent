import { execFile } from "node:child_process";
import { WorkspaceError } from "./types.ts";

const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const SAFE_GIT_PREFIX = [
  "--literal-pathspecs",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
  "-c",
  "core.askPass=",
  "-c",
  "diff.external=",
  "-c",
  "protocol.allow=never",
] as const;

function isUnsafeLocalConfigKey(rawKey: string): boolean {
  const key = rawKey.toLocaleLowerCase("en-US");
  return (
    /^url\..*\.(?:push)?insteadof$/.test(key) ||
    /^include(if)?\./.test(key) ||
    /^filter\./.test(key) ||
    key === "diff.external" ||
    /^diff\..*\.(?:command|textconv)$/.test(key) ||
    /^credential\./.test(key) ||
    /^remote\..*\.(?:proxy|pushurl|vcs)$/.test(key) ||
    /^(?:http\.proxy|https\.proxy|core\.(?:gitproxy|sshcommand|fsmonitor))$/.test(key)
  );
}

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

function executeGitRaw(
  cwd: string,
  args: readonly string[],
  acceptedExitCodes: readonly number[],
  maximumOutputBytes = MAX_GIT_OUTPUT,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...SAFE_GIT_PREFIX, ...args],
      {
        cwd,
        encoding: "utf8",
        env: minimalEnvironment(),
        maxBuffer: maximumOutputBytes,
        shell: false,
        signal,
        windowsHide: true,
      },
      (error, stdout) => {
        if (signal?.aborted) {
          reject(
            signal.reason ?? new DOMException("The Git operation was cancelled.", "AbortError"),
          );
          return;
        }
        if (
          error === null ||
          (typeof error.code === "number" && acceptedExitCodes.includes(error.code))
        ) {
          resolve(stdout);
          return;
        }
        const code = error.code;
        if (
          code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
          error.message.toLocaleLowerCase("en-US").includes("maxbuffer")
        ) {
          reject(
            new WorkspaceError(
              "artifact_too_large",
              "The workspace approval artifact exceeds its safe size limit.",
            ),
          );
          return;
        }
        reject(new WorkspaceError("git_failed", "A restricted Git operation failed."));
      },
    );
  });
}

async function assertNoUnsafeLocalConfig(cwd: string, signal?: AbortSignal): Promise<void> {
  const keys = await executeGitRaw(
    cwd,
    ["config", "--local", "--name-only", "--null", "--list"],
    [0],
    MAX_GIT_OUTPUT,
    signal,
  );
  if (keys.split("\0").some((key) => key !== "" && isUnsafeLocalConfigKey(key))) {
    throw new WorkspaceError(
      "unsafe_repository_config",
      "The repository has executable or network-rewriting Git configuration.",
    );
  }
}

async function executeGit(
  cwd: string,
  args: readonly string[],
  acceptedExitCodes: readonly number[],
  maximumOutputBytes = MAX_GIT_OUTPUT,
  signal?: AbortSignal,
): Promise<string> {
  // This inspection uses only Git's config parser and runs before commands such as
  // status, diff, and checkout that can invoke a configured driver.
  await assertNoUnsafeLocalConfig(cwd, signal);
  return executeGitRaw(cwd, args, acceptedExitCodes, maximumOutputBytes, signal);
}

export function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  return executeGit(cwd, args, [0], MAX_GIT_OUTPUT, signal);
}

export function runGitCapped(
  cwd: string,
  args: readonly string[],
  maximumOutputBytes: number,
): Promise<string> {
  if (!Number.isSafeInteger(maximumOutputBytes) || maximumOutputBytes < 1) {
    throw new WorkspaceError("artifact_too_large", "The workspace artifact limit is invalid.");
  }
  return executeGit(cwd, args, [0], maximumOutputBytes);
}

export function runGitNoIndexDiff(
  cwd: string,
  relativePath: string,
  maximumOutputBytes = MAX_GIT_OUTPUT,
): Promise<string> {
  const emptyDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  return executeGit(
    cwd,
    [
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-index",
      "--",
      emptyDevice,
      relativePath,
    ],
    [0, 1],
    maximumOutputBytes,
  );
}

export async function tryGit(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return await runGit(cwd, args);
  } catch {
    return undefined;
  }
}
