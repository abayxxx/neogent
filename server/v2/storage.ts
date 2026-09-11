import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function canonicalPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function makeRepoSlug(gitRoot: string): string {
  const canonical = canonicalPath(gitRoot);
  const name = path.basename(canonical).replace(/[^a-zA-Z0-9_-]/g, "-");
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${name}-${hash}`;
}

export function getNeogentStorageDir(gitRoot: string): string {
  if (process.env.NEOGENT_STORAGE_DIR) {
    return path.join(process.env.NEOGENT_STORAGE_DIR, makeRepoSlug(gitRoot));
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config", "neogent");
  return path.join(base, "repos", makeRepoSlug(gitRoot));
}
