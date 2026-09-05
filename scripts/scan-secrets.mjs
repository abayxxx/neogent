import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
  .toString("utf8")
  .split("\0")
  .filter(Boolean);

const secretPatterns = [
  /sk-or-v1-[A-Za-z0-9_-]{20,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{20,255})\b/,
  /\bnpm_[A-Za-z0-9]{36,255}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,255}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,255}\b/,
  /\bATATT3xFfGF0[A-Za-z0-9_-]{20,255}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const genericCredentialAssignment =
  /\b([A-Z][A-Z0-9_-]*)\s*[:=]\s*(?:"([^"\r\n]{16,})"|'([^'\r\n]{16,})'|([A-Za-z0-9_./+=:@-]{16,}))/gim;
const placeholderWords =
  /(?:example|placeholder|change-?me|replace|your[-_]|must-not|test|dummy|sample|fake|legacy|marker|forbidden)/i;
const credentialName =
  /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|CREDENTIAL)$/;

function hasGenericCredential(contents) {
  genericCredentialAssignment.lastIndex = 0;
  for (const match of contents.matchAll(genericCredentialAssignment)) {
    const [, name = "", doubleQuoted, singleQuoted, unquoted] = match;
    const value = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
    const normalizedName = name
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replaceAll("-", "_")
      .toUpperCase();
    if (!credentialName.test(normalizedName)) continue;
    if (placeholderWords.test(value)) continue;
    if (unquoted !== undefined && name !== name.toUpperCase()) continue;
    return true;
  }
  return false;
}

const findings = files.flatMap((file) => {
  let contents;
  try {
    contents = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return secretPatterns.some((pattern) => pattern.test(contents)) || hasGenericCredential(contents)
    ? [file]
    : [];
});

if (findings.length > 0) {
  console.error(`Potential credentials found in: ${findings.join(", ")}`);
  process.exitCode = 1;
}
