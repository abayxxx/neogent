const secretPatterns: readonly RegExp[] = [
  /sk-or-v1-[A-Za-z0-9_-]{20,}/u,
  /sk-[A-Za-z0-9]{20,}/u,
  /AKIA[0-9A-Z]{16}/u,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{20,255})\b/u,
  /\bnpm_[A-Za-z0-9]{36,255}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{20,255}\b/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /\bglpat-[A-Za-z0-9_-]{20,255}\b/u,
  /\bATATT3xFfGF0[A-Za-z0-9_-]{20,255}\b/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
];

const genericCredentialAssignment =
  /(?:"([A-Z][A-Z0-9_-]*)"|\b([A-Z][A-Z0-9_-]*))\s*[:=]\s*(?:"([^"\r\n]{16,})"|'([^'\r\n]{16,})'|([A-Za-z0-9_./+=:@-]{16,}))/gimu;
const placeholderWords =
  /^(?:your(?:[-_][a-z0-9]+)+|[a-z0-9]+[-_]placeholder|change[-_]?me|replace[-_]?me|placeholder|example|dummy|sample|fake|test)$/iu;
const credentialName =
  /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|CREDENTIAL)$/u;

export interface SecretScanResult {
  readonly passed: boolean;
  readonly findingCount: number;
}

export function scanPatchForSecrets(contents: string): SecretScanResult {
  const addedContents = contents
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n");
  let findingCount = secretPatterns.reduce(
    (count, pattern) => count + (pattern.test(addedContents) ? 1 : 0),
    0,
  );
  genericCredentialAssignment.lastIndex = 0;
  for (const match of addedContents.matchAll(genericCredentialAssignment)) {
    const [, quotedName, bareName, doubleQuoted, singleQuoted, unquoted] = match;
    const name = quotedName ?? bareName ?? "";
    const value = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
    const normalizedName = name
      .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
      .replaceAll("-", "_")
      .toUpperCase();
    if (!credentialName.test(normalizedName) || placeholderWords.test(value)) continue;
    if (unquoted !== undefined && name !== name.toUpperCase()) continue;
    findingCount += 1;
  }
  return Object.freeze({ passed: findingCount === 0, findingCount });
}
