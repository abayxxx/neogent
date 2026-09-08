import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

export interface DirectApiFileOperation {
  readonly operation: "write" | "delete";
  readonly path: string;
  readonly content?: string;
}

const MAX_OPERATIONS = 64;
const MAX_TOTAL_BYTES = 1024 * 1024;

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

async function validateParent(root: string, candidate: string): Promise<void> {
  let current = path.dirname(candidate);
  const missing: string[] = [];
  while (current !== root) {
    try {
      const stats = await lstat(current);
      if (
        !stats.isDirectory() ||
        stats.isSymbolicLink() ||
        !contained(root, await realpath(current))
      ) {
        throw new Error("A direct API patch path is unsafe.");
      }
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      missing.push(path.basename(current));
      current = path.dirname(current);
      if (!contained(root, current) && current !== root) {
        throw new Error("A direct API patch path escapes the worktree.");
      }
    }
  }
  if (missing.length > 0) await mkdir(path.dirname(candidate), { recursive: true, mode: 0o700 });
}

async function assertSafeTarget(root: string, relative: string): Promise<string> {
  if (
    relative.length === 0 ||
    relative.length > 1_024 ||
    path.isAbsolute(relative) ||
    relative.includes("\0")
  ) {
    throw new Error("A direct API patch path is invalid.");
  }
  const target = path.resolve(root, relative);
  if (!contained(root, target)) throw new Error("A direct API patch path escapes the worktree.");
  await validateParent(root, target);
  try {
    const stats = await lstat(target);
    if (!stats.isFile() || stats.isSymbolicLink() || !contained(root, await realpath(target))) {
      throw new Error("A direct API patch target is unsafe.");
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  return target;
}

async function writeAtomic(target: string, content: string): Promise<void> {
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function applyDirectApiPatch(
  worktree: string,
  operations: readonly DirectApiFileOperation[],
): Promise<void> {
  if (operations.length > MAX_OPERATIONS) throw new Error("The direct API patch is too large.");
  const root = await realpath(worktree);
  let bytes = 0;
  const resolved: { readonly operation: DirectApiFileOperation; readonly target: string }[] = [];
  for (const operation of operations) {
    bytes += Buffer.byteLength(operation.content ?? "", "utf8");
    if (bytes > MAX_TOTAL_BYTES) throw new Error("The direct API patch is too large.");
    resolved.push({ operation, target: await assertSafeTarget(root, operation.path) });
  }
  for (const { operation, target } of resolved) {
    if (operation.operation === "delete") {
      await unlink(target);
    } else {
      await writeAtomic(target, operation.content ?? "");
    }
  }
}
