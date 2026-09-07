import { realpath } from "node:fs/promises";
import path from "node:path";
import { ValidationError } from "./errors.ts";

export function isContainedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

export async function containedRealpath(
  root: string,
  candidate: string,
  label: string,
): Promise<string> {
  const [trustedRoot, resolved] = await Promise.all([realpath(root), realpath(candidate)]);
  if (!isContainedPath(trustedRoot, resolved)) {
    throw new ValidationError("path_escape", `${label} resolves outside the trusted worktree.`);
  }
  return resolved;
}
