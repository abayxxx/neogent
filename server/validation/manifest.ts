import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { ValidationError } from "./errors.ts";
import { containedRealpath } from "./path-security.ts";
import {
  type ResolvedValidationCommand,
  VALIDATION_NAMES,
  type ValidationCommand,
  type ValidationManifest,
  type ValidationName,
} from "./types.ts";

const allowedPrograms: Readonly<Record<ValidationName, ReadonlySet<string>>> = {
  test: new Set(["vitest", "jest", "node"]),
  typecheck: new Set(["tsc"]),
  lint: new Set(["biome", "eslint"]),
  build: new Set(["vite", "tsc"]),
};
const forbiddenWord =
  /^(?:pre|post)?(?:install|publish|deploy|release|migrate|migration|prepare|download|fetch)$/i;
const safeToken = /^[A-Za-z0-9_@./,:+=%~-]+$/;

function isForbiddenArgument(token: string): boolean {
  const optionName = token.replace(/^-+/, "").split("=", 1)[0] ?? "";
  return forbiddenWord.test(optionName);
}

function argumentPath(token: string): string {
  const equals = token.indexOf("=");
  return equals < 0 ? token : token.slice(equals + 1);
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validationName(value: string): ValidationName {
  if (!(VALIDATION_NAMES as readonly string[]).includes(value)) {
    throw new ValidationError("unsafe_command", `Validation script '${value}' is not allowlisted.`);
  }
  return value as ValidationName;
}

function parseCommand(name: ValidationName, source: unknown): ValidationCommand {
  if (typeof source !== "string" || source.length === 0 || source.length > 2_048) {
    throw new ValidationError("invalid_manifest", `Validation script '${name}' is invalid.`);
  }
  const shellSyntax = [
    ";",
    "&",
    "|",
    "`",
    "$",
    "<",
    ">",
    "\\",
    "'",
    '"',
    "(",
    ")",
    "{",
    "}",
    "[",
    "]",
    "*",
    "?",
    "!",
  ];
  if (/[\n\r]/.test(source) || shellSyntax.some((character) => source.includes(character))) {
    throw new ValidationError(
      "unsafe_command",
      `Validation script '${name}' contains unsafe shell syntax.`,
    );
  }
  const tokens = source.trim().split(/\s+/);
  const programName = tokens[0] ?? "";
  if (!allowedPrograms[name].has(programName)) {
    throw new ValidationError(
      "unsafe_command",
      `Validation script '${name}' uses an unsafe program.`,
    );
  }
  if (tokens.some((token) => !safeToken.test(token) || isForbiddenArgument(token))) {
    throw new ValidationError(
      "unsafe_command",
      `Validation script '${name}' contains an unsafe argument.`,
    );
  }
  if (
    tokens.some(
      (token) =>
        /(?:^|[/=])\.\.(?:[/]|$)/.test(token) ||
        /^[a-z]+:\/\//i.test(token) ||
        path.isAbsolute(argumentPath(token)),
    )
  ) {
    throw new ValidationError(
      "unsafe_command",
      `Validation script '${name}' contains an unsafe path or download target.`,
    );
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(programName)) {
    throw new ValidationError(
      "unsafe_command",
      `Validation script '${name}' cannot assign environment variables.`,
    );
  }
  if (programName === "node" && tokens[1] !== "--test") {
    throw new ValidationError(
      "unsafe_command",
      "The node validation program is restricted to --test.",
    );
  }
  return { name, programName, argv: tokens.slice(1) };
}

export async function loadValidationManifest(
  worktree: string,
  configuredNames: readonly string[] = VALIDATION_NAMES,
): Promise<ValidationManifest> {
  const root = await realpath(worktree);
  const selected = configuredNames.map(validationName);
  const manifestPath = path.join(root, "package.json");
  const bytes = await readFile(manifestPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ValidationError("invalid_manifest", "package.json is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("invalid_manifest", "package.json must be an object.");
  }
  const scripts = (parsed as { readonly scripts?: unknown }).scripts;
  if (
    scripts !== undefined &&
    (scripts === null || typeof scripts !== "object" || Array.isArray(scripts))
  ) {
    throw new ValidationError("invalid_manifest", "package.json scripts must be an object.");
  }
  const record = (scripts ?? {}) as Readonly<Record<string, unknown>>;
  const commands: Partial<Record<ValidationName, ValidationCommand>> = {};
  for (const name of selected) {
    if (record[name] !== undefined) commands[name] = parseCommand(name, record[name]);
  }
  for (const command of Object.values(commands)) {
    if (command) {
      Object.freeze(command.argv);
      Object.freeze(command);
    }
  }
  return Object.freeze({
    version: 1,
    root,
    digest: digest(bytes),
    commands: Object.freeze(commands),
  });
}

export async function validateManifestDigest(worktree: string, expected: string): Promise<void> {
  const root = await realpath(worktree);
  const actual = digest(await readFile(path.join(root, "package.json")));
  if (actual !== expected) {
    throw new ValidationError(
      "manifest_changed",
      "package.json changed after the trusted validation snapshot.",
    );
  }
}

export async function resolveValidationCommand(
  worktree: string,
  manifest: ValidationManifest,
  requestedName: string,
): Promise<ResolvedValidationCommand> {
  const root = await realpath(worktree);
  if (root !== manifest.root)
    throw new ValidationError("path_escape", "Validation manifest belongs to another worktree.");
  const name = validationName(requestedName);
  if (!manifest.commands[name])
    throw new ValidationError(
      "unsafe_command",
      `Validation script '${name}' was not selected in the trusted manifest.`,
    );
  const freshManifest = await loadValidationManifest(root, [name]);
  if (freshManifest.digest !== manifest.digest) {
    throw new ValidationError(
      "manifest_changed",
      "package.json changed after the trusted validation snapshot.",
    );
  }
  const command = freshManifest.commands[name];
  if (!command) {
    throw new ValidationError("invalid_manifest", `Validation script '${name}' disappeared.`);
  }
  const candidate = path.join(root, "node_modules", ".bin", command.programName);
  const program = await containedRealpath(root, candidate, "Validation executable");
  return { name, program, argv: command.argv };
}
