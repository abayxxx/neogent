import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface SecretScanResult {
  readonly clean: boolean;
  readonly detectedKeys: readonly string[];
}

export interface ValidationScriptResult {
  readonly command: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly output: string;
}

const SECRET_PATTERNS = [
  { name: "Private Key", regex: /-----BEGIN [A-Z ]+ PRIVATE KEY-----/ },
  {
    name: "AWS Access Key",
    regex: /(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}/,
  },
  { name: "GitHub Token", regex: /gh[pousr]_[A-Za-z0-9_]{36,255}/ },
  { name: "Slack Token", regex: /xox[baprs]-[0-9]{10,13}-[0-9]{10,13}[a-zA-Z0-9-]*/ },
  { name: "Atlassian API Token", regex: /ATATT3xFfGF0[A-Za-z0-9_\-=+]{24,}/ },
  {
    name: "Generic API Key assignment",
    regex: /(?:api[_-]?key|secret|password|bearer|auth)\s*[:=]\s*["'][A-Za-z0-9_-]{16,}["']/i,
  },
];

export function scanPatchForSecrets(patchText: string): SecretScanResult {
  const addedLines = patchText
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));

  const detected = new Set<string>();

  for (const line of addedLines) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(line)) {
        detected.add(pattern.name);
      }
    }
  }

  return {
    clean: detected.size === 0,
    detectedKeys: Object.freeze([...detected]),
  };
}

export async function runWorktreeValidations(
  worktreePath: string,
  commands: readonly string[] = [],
  executor: (
    cmd: string,
    args: string[],
    cwd: string,
  ) => Promise<{ stdout: string; stderr: string; exitCode: number }> = async (cmd, args, cwd) => {
    try {
      const { stdout, stderr } = await exec(cmd, args, {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (error: unknown) {
      const err = error as { stdout?: string; stderr?: string; code?: number };
      return {
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? "",
        exitCode: typeof err.code === "number" ? err.code : 1,
      };
    }
  },
): Promise<readonly ValidationScriptResult[]> {
  if (commands.length === 0) return [];

  const results: ValidationScriptResult[] = [];

  for (const commandLine of commands) {
    const parts = commandLine.trim().split(/\s+/);
    if (parts.length === 0 || !parts[0]) continue;

    const [cmd, ...args] = parts;
    const res = await executor(cmd, args, worktreePath);
    const passed = res.exitCode === 0;
    const combinedOutput = `${res.stdout}\n${res.stderr}`.trim();

    results.push({
      command: commandLine,
      passed,
      exitCode: res.exitCode,
      output: combinedOutput.slice(0, 4096),
    });
  }

  return Object.freeze(results);
}
