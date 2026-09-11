import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getNeogentStorageDir } from "./storage.ts";

export interface JiraProjectBinding {
  readonly projectKeys: readonly string[];
  readonly baseUrl?: string;
  readonly components?: readonly string[];
  readonly labels?: readonly string[];
  readonly customFields?: Readonly<Record<string, string>>;
}

export const jiraProjectBindingSchema = z
  .object({
    projectKeys: z
      .array(z.string().trim().min(1).toUpperCase())
      .min(1, "At least one Jira project key is required."),
    baseUrl: z.string().url().optional(),
    components: z.array(z.string().trim().min(1)).optional(),
    labels: z.array(z.string().trim().min(1)).optional(),
    customFields: z.record(z.string().trim().min(1), z.string()).optional(),
  })
  .strict();

export interface JiraIssueLike {
  readonly key: string;
  readonly projectKey?: string;
  readonly components?: readonly string[];
  readonly labels?: readonly string[];
  readonly customFields?: Readonly<Record<string, string>>;
}

export interface BindingValidationResult {
  readonly matched: boolean;
  readonly reason?: string;
}

export class JiraBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraBindingError";
  }
}

const BINDING_FILE_NAME = "binding.json";

export function bindingFilePath(gitRoot: string): string {
  return path.join(getNeogentStorageDir(gitRoot), BINDING_FILE_NAME);
}

export function legacyBindingFilePath(gitRoot: string): string {
  return path.join(gitRoot, ".neogent", BINDING_FILE_NAME);
}

export async function loadJiraBinding(gitRoot: string): Promise<JiraProjectBinding | null> {
  const filePath = bindingFilePath(gitRoot);
  const legacyPath = legacyBindingFilePath(gitRoot);

  let raw = "";
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    try {
      raw = await readFile(legacyPath, "utf8");
    } catch {
      return null;
    }
  }

  try {
    const parsed = JSON.parse(raw);
    const validated = jiraProjectBindingSchema.safeParse(parsed);
    if (!validated.success) {
      throw new JiraBindingError(
        `Jira binding file at ${filePath} is invalid: ${validated.error.message}`,
      );
    }
    return validated.data;
  } catch (error: unknown) {
    if (error instanceof JiraBindingError) throw error;
    throw new JiraBindingError(
      `Failed to read Jira binding at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function saveJiraBinding(
  gitRoot: string,
  binding: JiraProjectBinding,
): Promise<JiraProjectBinding> {
  const validated = jiraProjectBindingSchema.safeParse(binding);
  if (!validated.success) {
    throw new JiraBindingError(`Invalid Jira binding data: ${validated.error.message}`);
  }

  const storageDir = getNeogentStorageDir(gitRoot);
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(storageDir, BINDING_FILE_NAME);
  const content = `${JSON.stringify(validated.data, null, 2)}\n`;
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  return validated.data;
}

export function extractProjectKeyFromIssueKey(issueKey: string): string {
  const parts = issueKey.trim().toUpperCase().split("-");
  return parts.length > 1 ? parts[0] : issueKey.trim().toUpperCase();
}

export function validateIssueBinding(
  issue: JiraIssueLike,
  binding: JiraProjectBinding | null,
): BindingValidationResult {
  if (!binding?.projectKeys || binding.projectKeys.length === 0) {
    return {
      matched: false,
      reason: "Repository has no explicit Jira project binding configured. Fails closed.",
    };
  }

  const issueProjectKey = (
    issue.projectKey ?? extractProjectKeyFromIssueKey(issue.key)
  ).toUpperCase();

  const allowedProjectKeys = new Set(binding.projectKeys.map((k) => k.toUpperCase()));
  if (!allowedProjectKeys.has(issueProjectKey)) {
    return {
      matched: false,
      reason: `Issue ${issue.key} project key '${issueProjectKey}' is not in the confirmed allowed project keys [${[...allowedProjectKeys].join(", ")}].`,
    };
  }

  // Check components filter if specified
  if (binding.components && binding.components.length > 0) {
    const allowedComponents = new Set(binding.components.map((c) => c.trim().toLowerCase()));
    const issueComponents = (issue.components ?? []).map((c) => c.trim().toLowerCase());
    const hasMatchingComponent = issueComponents.some((c) => allowedComponents.has(c));
    if (!hasMatchingComponent) {
      return {
        matched: false,
        reason: `Issue ${issue.key} components [${issueComponents.join(", ")}] do not match binding selector [${[...allowedComponents].join(", ")}].`,
      };
    }
  }

  // Check labels filter if specified
  if (binding.labels && binding.labels.length > 0) {
    const allowedLabels = new Set(binding.labels.map((l) => l.trim().toLowerCase()));
    const issueLabels = (issue.labels ?? []).map((l) => l.trim().toLowerCase());
    const hasMatchingLabel = issueLabels.some((l) => allowedLabels.has(l));
    if (!hasMatchingLabel) {
      return {
        matched: false,
        reason: `Issue ${issue.key} labels [${issueLabels.join(", ")}] do not match binding selector [${[...allowedLabels].join(", ")}].`,
      };
    }
  }

  // Check custom fields filter if specified
  if (binding.customFields && Object.keys(binding.customFields).length > 0) {
    const issueFields = issue.customFields ?? {};
    for (const [key, expectedValue] of Object.entries(binding.customFields)) {
      if (issueFields[key] !== expectedValue) {
        return {
          matched: false,
          reason: `Issue ${issue.key} custom field '${key}' (value: '${issueFields[key]}') does not match expected '${expectedValue}'.`,
        };
      }
    }
  }

  return { matched: true };
}

export function assertIssueMatchesBinding(
  issue: JiraIssueLike,
  binding: JiraProjectBinding | null,
): void {
  const result = validateIssueBinding(issue, binding);
  if (!result.matched) {
    throw new JiraBindingError(
      result.reason ?? "Task outside confirmed repository binding fails closed.",
    );
  }
}
