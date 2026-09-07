export const VALIDATION_NAMES = ["test", "typecheck", "lint", "build"] as const;
export type ValidationName = (typeof VALIDATION_NAMES)[number];

export interface ValidationCommand {
  readonly name: ValidationName;
  readonly programName: string;
  readonly argv: readonly string[];
}

export interface ResolvedValidationCommand {
  readonly name: ValidationName;
  readonly program: string;
  readonly argv: readonly string[];
}

export interface ValidationManifest {
  readonly version: 1;
  readonly root: string;
  readonly digest: string;
  readonly commands: Readonly<Partial<Record<ValidationName, ValidationCommand>>>;
}

export type ValidationStatus = "passed" | "failed" | "timed_out" | "cancelled" | "unavailable";

export interface ValidationResult {
  readonly name: ValidationName;
  readonly program: string | null;
  readonly argv: readonly string[];
  readonly status: ValidationStatus;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly queuedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string;
}

export interface ValidationRunRequest {
  readonly cwd: string;
  readonly worktree?: string;
  readonly manifest: ValidationManifest;
  readonly name: ValidationName | string;
  readonly signal?: AbortSignal;
}

export interface ValidationHandle {
  readonly result: Promise<ValidationResult>;
  cancel(): void;
}
