import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { redactValue } from "../jobs/redaction.ts";
import { resolveExactWorktree } from "./process.ts";

const EXCLUDED = new Set([".git", ".neogent", "node_modules", "dist", "build", "coverage"]);
const MAX_FILES = 200;
const MAX_FILE_BYTES = 32 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const SENSITIVE_BASENAME = /^(?:\.env.*|\.npmrc|\.netrc|id_rsa|id_ed25519)$/iu;
const SENSITIVE_EXTENSION = /\.(?:pem|key|p12|pfx)$/iu;
const PRIVATE_KEY = /-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----/u;

export interface DirectApiContextFile {
  readonly path: string;
  readonly content: string;
}

function looksBinary(value: Buffer): boolean {
  return value.subarray(0, Math.min(value.length, 8_192)).includes(0);
}

function isSensitivePath(relative: string): boolean {
  const basename = path.basename(relative);
  return SENSITIVE_BASENAME.test(basename) || SENSITIVE_EXTENSION.test(basename);
}

export async function collectDirectApiContext(
  worktree: string,
): Promise<readonly DirectApiContextFile[]> {
  const root = await resolveExactWorktree(worktree);
  const files: DirectApiContextFile[] = [];
  let total = 0;
  async function visit(directory: string): Promise<void> {
    if (files.length >= MAX_FILES || total >= MAX_TOTAL_BYTES) return;
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      if (files.length >= MAX_FILES || total >= MAX_TOTAL_BYTES) return;
      if (EXCLUDED.has(entry.name) || entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      const canonical = await realpath(absolute);
      const relative = path.relative(root, canonical);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      if (entry.isDirectory()) {
        await visit(canonical);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSensitivePath(relative)) continue;
      const bytes = await readFile(canonical);
      if (bytes.length > MAX_FILE_BYTES || looksBinary(bytes)) continue;
      const remaining = MAX_TOTAL_BYTES - total;
      const included = bytes.subarray(0, remaining);
      const decoded = included.toString("utf8");
      if (PRIVATE_KEY.test(decoded)) continue;
      const redacted = redactValue(decoded, "externalContent");
      const content = typeof redacted === "string" ? redacted : "[REDACTED]";
      if (content !== decoded) continue;
      total += Buffer.byteLength(content, "utf8");
      files.push(Object.freeze({ path: relative.split(path.sep).join("/"), content }));
    }
  }
  await visit(root);
  return Object.freeze(files);
}
