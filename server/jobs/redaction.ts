import type { NormalizedJiraIssue, RedactedAuditValue } from "../../shared/contracts.ts";

const sensitiveKey =
  /(?:authorization|cookie|password|passwd|secret|token|api[-_]?key|credential)/i;
const bearerValue = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const environmentSecret =
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*)\s*=\s*([^\s]+)/gi;
const providerToken =
  /(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|npm_[A-Za-z0-9]{20,255}|xox[baprs]-[A-Za-z0-9-]{20,255}|glpat-[A-Za-z0-9_-]{20,255}|AIza[A-Za-z0-9_-]{30,255}|ATATT3[A-Za-z0-9_-]{20,255}|sk-(?:ant-(?:api\d{2}-)?|proj-|svcacct-)?[A-Za-z0-9_-]{20,255})/g;
const opaqueCandidate = /[A-Za-z0-9_+/=-]{24,255}/g;
const outputKey = /(?:output|stdout|stderr|externalContent)/i;

export type RedactedValue = RedactedAuditValue | readonly RedactedValue[] | RedactedObject;
export interface RedactedObject {
  readonly [key: string]: RedactedValue;
}

const MAX_REDACTION_DEPTH = 8;
const MAX_AUDIT_DETAIL_FIELDS = 64;

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let result = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    result -= probability * Math.log2(probability);
  }
  return result;
}

function looksOpaque(value: string): boolean {
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[_+/=-]/].filter((pattern) =>
    pattern.test(value),
  ).length;
  return classes >= 3 && entropy(value) >= 3.5;
}

function redactString(value: string, key: string): string {
  let redacted = value
    .replace(bearerValue, "[REDACTED]")
    .replace(environmentSecret, "$1=[REDACTED]")
    .replace(providerToken, "[REDACTED]");
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(redacted)) {
    try {
      const url = new URL(redacted);
      if (url.username || url.password) {
        url.username = "[REDACTED]";
        url.password = "";
      }
      for (const key of [...url.searchParams.keys()]) {
        if (sensitiveKey.test(key)) url.searchParams.set(key, "[REDACTED]");
      }
      redacted = url.toString();
    } catch {
      redacted = redacted.replace(
        /([?&](?:token|secret|password|api[-_]?key)=)[^&\s]+/gi,
        "$1[REDACTED]",
      );
    }
  } else {
    redacted = redacted.replace(
      /([?&](?:token|secret|password|api[-_]?key)=)[^&\s]+/gi,
      "$1[REDACTED]",
    );
  }
  if (outputKey.test(key)) {
    redacted = redacted.replace(opaqueCandidate, (candidate) =>
      looksOpaque(candidate) ? "[REDACTED]" : candidate,
    );
  }
  return redacted;
}

export function redactValue(value: unknown, key = ""): RedactedValue {
  return redactRecursive(value, key, new WeakSet<object>(), 0);
}

function redactExternalText(value: string): string {
  const redacted = redactValue(value, "externalContent");
  return typeof redacted === "string" ? redacted : "[REDACTED]";
}

/** Sanitizes untrusted Jira text before it is persisted or passed to a model. */
export function redactNormalizedJiraIssue(issue: NormalizedJiraIssue): NormalizedJiraIssue {
  return Object.freeze({
    ...issue,
    id: redactExternalText(issue.id),
    key: redactExternalText(issue.key),
    projectKey: redactExternalText(issue.projectKey),
    summary: redactExternalText(issue.summary),
    description: redactExternalText(issue.description),
    issueType: redactExternalText(issue.issueType),
    status: redactExternalText(issue.status),
    components: Object.freeze(issue.components.map(redactExternalText)),
    labels: Object.freeze(issue.labels.map(redactExternalText)),
    ...(issue.assigneeAccountId
      ? { assigneeAccountId: redactExternalText(issue.assigneeAccountId) }
      : {}),
    browseUrl: redactExternalText(issue.browseUrl),
  });
}

function redactRecursive(
  value: unknown,
  key: string,
  seen: WeakSet<object>,
  depth: number,
): RedactedValue {
  if (sensitiveKey.test(key)) return "[REDACTED]";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return redactString(value, key);
  if (depth >= MAX_REDACTION_DEPTH) return "[REDACTED]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[REDACTED]";
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => redactRecursive(item, key, seen, depth + 1));
    }
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        redactRecursive(child, key ? `${key}.${childKey}` : childKey, seen, depth + 1),
      ]),
    );
  }
  return String(value);
}

export interface CappedOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
}

export function capUtf8Output(value: string, maxBytes: number): CappedOutput {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("Invalid output byte cap.");
  const originalBytes = Buffer.byteLength(value);
  if (originalBytes <= maxBytes) return { text: value, truncated: false, originalBytes };
  let text = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    text += character;
    bytes += characterBytes;
  }
  return { text, truncated: true, originalBytes };
}

export function boundedAuditDetails(
  details: Readonly<Record<string, unknown>>,
  maxOutputBytes: number,
): Readonly<Record<string, RedactedAuditValue>> {
  const flattened: Record<string, RedactedAuditValue> = {};
  const visit = (value: RedactedValue, key: string): void => {
    if (Object.keys(flattened).length >= MAX_AUDIT_DETAIL_FIELDS) return;
    if (Array.isArray(value)) {
      for (const [index, child] of value.entries()) visit(child, `${key}/${index}`);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [childKey, child] of Object.entries(value)) {
        visit(child, `${key}/${childKey.replaceAll("~", "~0").replaceAll("/", "~1")}`);
      }
      return;
    }
    if (typeof value === "string") {
      const capped = capUtf8Output(value, maxOutputBytes);
      flattened[key] = capped.text;
      if (capped.truncated) flattened[`$truncated:${key}`] = true;
      return;
    }
    flattened[key] = value;
  };
  for (const [key, value] of Object.entries(details)) {
    const escapedKey = key.replaceAll("~", "~0").replaceAll("/", "~1");
    visit(redactValue(value, key), `/${escapedKey}`);
  }
  return flattened;
}
