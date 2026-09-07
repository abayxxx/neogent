import { access as fileAccess, writeFile as writeFileContents } from "node:fs/promises";
import path from "node:path";
import { ValidationError } from "./errors.ts";

export interface SandboxRequest {
  readonly program: string;
  readonly argv: readonly string[];
  readonly worktree: string;
  readonly privateDirectory: string;
  readonly runtimeDirectory: string;
}

export interface SandboxedInvocation {
  readonly program: string;
  readonly argv: readonly string[];
}

export interface ProcessSandbox {
  prepare(request: SandboxRequest): Promise<SandboxedInvocation>;
}

export class ControlledSandbox implements ProcessSandbox {
  async prepare(request: SandboxRequest): Promise<SandboxedInvocation> {
    return { program: request.program, argv: [...request.argv] };
  }
}

function profileString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export class MacOsSandbox implements ProcessSandbox {
  readonly #platform: NodeJS.Platform;
  readonly #sandboxExecutable: string;
  readonly #access: (path: string) => Promise<void>;
  readonly #writeFile: typeof writeFileContents;

  constructor(
    options: {
      readonly platform?: NodeJS.Platform;
      readonly sandboxExecutable?: string;
      readonly access?: (path: string) => Promise<void>;
      readonly writeFile?: typeof writeFileContents;
    } = {},
  ) {
    this.#platform = options.platform ?? process.platform;
    this.#sandboxExecutable = options.sandboxExecutable ?? "/usr/bin/sandbox-exec";
    this.#access = options.access ?? fileAccess;
    this.#writeFile = options.writeFile ?? writeFileContents;
  }

  async prepare(request: SandboxRequest): Promise<SandboxedInvocation> {
    if (this.#platform !== "darwin") {
      throw new ValidationError(
        "sandbox_unavailable",
        "The production validation sandbox is unavailable on this operating system.",
      );
    }
    try {
      await this.#access(this.#sandboxExecutable);
    } catch {
      throw new ValidationError(
        "sandbox_unavailable",
        "macOS sandbox-exec is unavailable; validation failed closed.",
      );
    }
    const profilePath = path.join(request.privateDirectory, "validation.sb");
    const worktree = profileString(request.worktree);
    const privateDirectory = profileString(request.privateDirectory);
    const runtimeDirectory = profileString(request.runtimeDirectory);
    const program = profileString(request.program);
    const profile = [
      "(version 1)",
      '(import "dyld-support.sb")',
      "(deny default)",
      "(allow process*)",
      "(allow mach*)",
      "(allow ipc*)",
      "(allow sysctl-read)",
      "(allow file-read-metadata)",
      `(allow file-read-data (literal "${program}") (subpath "${worktree}") (subpath "${privateDirectory}") (subpath "${runtimeDirectory}"))`,
      '(allow file-read-data (subpath "/bin") (subpath "/usr/bin"))',
      '(allow file-read-data (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/private/var/db/dyld"))',
      `(allow file-map-executable (literal "${program}") (subpath "${worktree}") (subpath "${runtimeDirectory}") (subpath "/bin") (subpath "/usr/bin") (subpath "/System/Library") (subpath "/usr/lib"))`,
      '(allow file-read-data (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
      `(allow file-write* (subpath "${worktree}") (subpath "${privateDirectory}") (literal "/dev/null"))`,
      "(deny network*)",
    ].join("\n");
    await this.#writeFile(profilePath, profile, { mode: 0o600 });
    return {
      program: this.#sandboxExecutable,
      argv: ["-f", profilePath, request.program, ...request.argv],
    };
  }
}
