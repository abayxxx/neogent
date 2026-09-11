import type { Stats } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { V2JiraTask } from "./jira.ts";

export const LIMITS = {
  MAX_TITLE_LENGTH: 256,
  MAX_DESCRIPTION_BYTES: 32_768,
  MAX_PARENT_CONTEXT_BYTES: 16_384,
  MAX_COMMENT_BYTES: 4_096,
  MAX_TOTAL_COMMENTS_BYTES: 32_768,
  MAX_COMMENTS_COUNT: 10,
  MAX_USER_NOTES_BYTES: 32_768,
  MAX_LOCAL_FILE_BYTES: 65_536,
  MAX_ATTACHED_FILES: 5,
} as const;

export interface AttachedFileContext {
  readonly path: string;
  readonly content: string;
}

export interface ContextSnapshot {
  readonly issueKey: string;
  readonly title: string;
  readonly description: string;
  readonly parentContext?: string;
  readonly comments: readonly string[];
  readonly labels: readonly string[];
  readonly components: readonly string[];
  readonly userNotes: readonly string[];
  readonly attachedFiles: readonly AttachedFileContext[];
  readonly snapshotAt: string;
}

export interface PreRunCheckResult {
  readonly sufficient: boolean;
  readonly missingCriteria?: string;
  readonly prompt?: string;
}

export class ContextIntakeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextIntakeError";
  }
}

export async function readLocalContextFile(
  repoRoot: string,
  relativePath: string,
): Promise<AttachedFileContext> {
  const cleanRelative = relativePath.trim();
  if (!cleanRelative) {
    throw new ContextIntakeError("Relative path cannot be empty.");
  }

  const canonicalRoot = await realpath(repoRoot);
  const resolvedTarget = path.resolve(canonicalRoot, cleanRelative);

  // 1. Existence and lstat inspection
  let stat: Stats;
  try {
    stat = await lstat(resolvedTarget);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ContextIntakeError(`Context file not found at '${cleanRelative}': ${message}`);
  }

  if (stat.isSymbolicLink()) {
    throw new ContextIntakeError(`Symlinks are not allowed for context files: '${cleanRelative}'`);
  }

  if (!stat.isFile()) {
    throw new ContextIntakeError(`Target is not a regular file: '${cleanRelative}'`);
  }

  if (stat.size > LIMITS.MAX_LOCAL_FILE_BYTES) {
    throw new ContextIntakeError(
      `Context file exceeds size limit of ${LIMITS.MAX_LOCAL_FILE_BYTES} bytes (${stat.size} bytes): '${cleanRelative}'`,
    );
  }

  // 2. Canonical path escape prevention
  const canonicalTarget = await realpath(resolvedTarget);
  if (
    canonicalTarget !== canonicalRoot &&
    !canonicalTarget.startsWith(`${canonicalRoot}${path.sep}`)
  ) {
    throw new ContextIntakeError(
      `Context file path escapes repository boundaries: '${cleanRelative}'`,
    );
  }

  // 3. Read content and reject binary
  const buffer = await readFile(canonicalTarget);
  if (buffer.includes(0)) {
    throw new ContextIntakeError(
      `Binary content is not supported for text context: '${cleanRelative}'`,
    );
  }

  const content = buffer.toString("utf8");
  return {
    path: path.relative(canonicalRoot, canonicalTarget),
    content,
  };
}

export function buildContextSnapshot(
  task: V2JiraTask,
  userNotes: readonly string[] = [],
  attachedFiles: readonly AttachedFileContext[] = [],
): ContextSnapshot {
  const title = task.summary.slice(0, LIMITS.MAX_TITLE_LENGTH);
  const description = task.description.slice(0, LIMITS.MAX_DESCRIPTION_BYTES);

  let parentContext: string | undefined;
  if (task.parent) {
    const parentDesc = task.parent.description ? `\n${task.parent.description}` : "";
    const rawParent = `Parent ${task.parent.key}: ${task.parent.summary}${parentDesc}`;
    parentContext = rawParent.slice(0, LIMITS.MAX_PARENT_CONTEXT_BYTES);
  }

  let totalCommentBytes = 0;
  const comments: string[] = [];
  for (const c of task.comments.slice(-LIMITS.MAX_COMMENTS_COUNT)) {
    const formatted = `[${c.author} on ${c.createdAt}]: ${c.body}`.slice(
      0,
      LIMITS.MAX_COMMENT_BYTES,
    );
    if (totalCommentBytes + formatted.length > LIMITS.MAX_TOTAL_COMMENTS_BYTES) {
      break;
    }
    totalCommentBytes += formatted.length;
    comments.push(formatted);
  }

  const boundedUserNotes = userNotes
    .map((n) => n.trim())
    .filter(Boolean)
    .slice(0, 20);

  const boundedAttachedFiles = attachedFiles.slice(0, LIMITS.MAX_ATTACHED_FILES);

  return Object.freeze({
    issueKey: task.key,
    title,
    description,
    parentContext,
    comments: Object.freeze(comments),
    labels: Object.freeze([...task.labels]),
    components: Object.freeze([...task.components]),
    userNotes: Object.freeze(boundedUserNotes),
    attachedFiles: Object.freeze(boundedAttachedFiles),
    snapshotAt: new Date().toISOString(),
  });
}

const CRITERIA_KEYWORDS = [
  "acceptance criteria",
  "acceptance criterion",
  "expected behavior",
  "requirements",
  "scope",
  "steps to reproduce",
  "ac:",
  "goal:",
];

export function checkContextSufficiency(snapshot: ContextSnapshot): PreRunCheckResult {
  if (!snapshot.title || snapshot.title.trim().length < 5) {
    return {
      sufficient: false,
      missingCriteria: "Objective title is too short or missing",
      prompt: `Task ${snapshot.issueKey} title is minimal. Please clarify the primary objective:`,
    };
  }

  // Check if we have user notes or attached files that provide clarification
  const hasUserContext = snapshot.userNotes.length > 0 || snapshot.attachedFiles.length > 0;
  if (hasUserContext) {
    return { sufficient: true };
  }

  const fullText =
    `${snapshot.description}\n${snapshot.parentContext ?? ""}\n${snapshot.comments.join("\n")}`.toLowerCase();

  const hasKeywords = CRITERIA_KEYWORDS.some((kw) => fullText.includes(kw));
  const isDetailed = snapshot.description.trim().length >= 80;

  if (hasKeywords || isDetailed) {
    return { sufficient: true };
  }

  return {
    sufficient: false,
    missingCriteria: "Missing clear acceptance criteria or scope",
    prompt: `Task ${snapshot.issueKey} has minimal description without clear acceptance criteria or scope. What are the acceptance criteria?`,
  };
}
