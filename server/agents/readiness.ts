import { spawn } from "node:child_process";
import path from "node:path";
import type { AgentBackend, AgentBackendStatus } from "../../shared/contracts.ts";
import { resolveTrustedExecutable } from "./process.ts";
import type { AgentReadinessChecker } from "./types.ts";

interface ReadinessOptions {
  readonly minimumCodexVersion?: string;
  readonly minimumClaudeVersion?: string;
  readonly configuredDirectApiProviders?: readonly string[];
  readonly timeoutMs?: number;
}

interface ProbeResult {
  readonly exitCode: number | null;
  readonly output: string;
  readonly missing: boolean;
}

async function trustedExecutable(candidate: string): Promise<string | undefined> {
  try {
    return await resolveTrustedExecutable(candidate);
  } catch {
    return undefined;
  }
}

const PROBE_OUTPUT_BYTES = 8_192;

function parseVersion(value: string): readonly [number, number, number] | undefined {
  const match = /(?:^|\s|v)(\d+)\.(\d+)\.(\d+)(?:\s|$|-)/u.exec(value);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  return [major, minor, patch];
}

function compatible(actual: string, minimum: string): boolean {
  const actualParts = parseVersion(actual);
  const minimumParts = parseVersion(minimum);
  if (!actualParts || !minimumParts) return false;
  for (let index = 0; index < actualParts.length; index += 1) {
    const left = actualParts[index] ?? 0;
    const right = minimumParts[index] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

function probe(
  executable: string,
  argv: readonly string[],
  timeoutMs: number,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let output = "";
    let bytes = 0;
    let settled = false;
    const child = spawn(executable, [...argv], {
      env: {
        HOME: process.env.HOME,
        LANG: "C.UTF-8",
        LC_ALL: "C",
        NO_COLOR: "1",
        PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= PROBE_OUTPUT_BYTES) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: null, output: "", missing: error.code === "ENOENT" });
    });
    child.once("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, output: output.slice(0, PROBE_OUTPUT_BYTES), missing: false });
    });
  });
}

export class CliAgentReadinessChecker implements AgentReadinessChecker {
  readonly #minimumCodexVersion: string;
  readonly #minimumClaudeVersion: string;
  readonly #providers: ReadonlySet<string>;
  readonly #timeoutMs: number;

  constructor(options: ReadinessOptions = {}) {
    this.#minimumCodexVersion = options.minimumCodexVersion ?? "0.1.0";
    this.#minimumClaudeVersion = options.minimumClaudeVersion ?? "2.1.248";
    this.#providers = new Set(options.configuredDirectApiProviders ?? []);
    this.#timeoutMs = options.timeoutMs ?? 5_000;
  }

  async check(backend: AgentBackend): Promise<AgentBackendStatus> {
    if (backend.kind === "direct-api") {
      return {
        kind: "direct-api",
        provider: backend.provider,
        configured: this.#providers.has(backend.provider),
      };
    }
    const loginCommand = backend.kind === "codex-cli" ? "codex login" : "claude";
    const executable = await trustedExecutable(backend.executable);
    if (!executable) return { ...backend, status: "missing", loginCommand };
    const versionProbe = await probe(executable, ["--version"], this.#timeoutMs);
    if (versionProbe.missing) {
      return { ...backend, status: "missing", loginCommand };
    }
    const version = parseVersion(versionProbe.output);
    const minimum =
      backend.kind === "codex-cli" ? this.#minimumCodexVersion : this.#minimumClaudeVersion;
    if (versionProbe.exitCode !== 0 || !version || !compatible(versionProbe.output, minimum)) {
      return {
        ...backend,
        status: "incompatible",
        version: version ? version.join(".") : undefined,
        loginCommand,
      };
    }
    const authArgv = backend.kind === "codex-cli" ? ["login", "status"] : ["auth", "status"];
    const authProbe = await probe(executable, authArgv, this.#timeoutMs);
    return {
      ...backend,
      status: authProbe.exitCode === 0 ? "authenticated" : "logged_out",
      version: version.join("."),
      loginCommand: authProbe.exitCode === 0 ? undefined : loginCommand,
    };
  }
}
