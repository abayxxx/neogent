import { z } from "zod";
import type { JiraProjectBinding } from "./jira-binding.ts";
import { validateIssueBinding } from "./jira-binding.ts";

export interface JiraParentInfo {
  readonly key: string;
  readonly summary: string;
  readonly issueType?: string;
  readonly description?: string;
}

export interface JiraSubtaskInfo {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
}

export interface JiraCommentInfo {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface V2JiraTask {
  readonly id: string;
  readonly key: string;
  readonly projectKey: string;
  readonly summary: string;
  readonly description: string;
  readonly issueType: string;
  readonly status: string;
  readonly components: readonly string[];
  readonly labels: readonly string[];
  readonly parent?: JiraParentInfo;
  readonly subtasks: readonly JiraSubtaskInfo[];
  readonly comments: readonly JiraCommentInfo[];
  readonly customFields?: Readonly<Record<string, string>>;
}

export interface TaskHierarchyItem {
  readonly index: number;
  readonly task: V2JiraTask;
  readonly isSubtask: boolean;
  readonly parentKey?: string;
  readonly displayLine: string;
}

export class JiraClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraClientError";
  }
}

const MAX_DESCRIPTION_LENGTH = 32_768;
const MAX_ADF_NODES = 5_000;
const MAX_ADF_DEPTH = 32;

function appendBounded(target: string[], text: string, used: number, max: number): number {
  if (used >= max) return used;
  const part = text.slice(0, max - used);
  target.push(part);
  return used + part.length;
}

export function parseAdfOrText(value: unknown, maxLength = MAX_DESCRIPTION_LENGTH): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.slice(0, maxLength);
  if (typeof value !== "object" || Array.isArray(value)) return "";

  const output: string[] = [];
  let visited = 0;
  let used = 0;

  const visit = (node: unknown, depth: number): void => {
    if (used >= maxLength || visited >= MAX_ADF_NODES) return;
    if (depth > MAX_ADF_DEPTH || node === null || typeof node !== "object" || Array.isArray(node)) {
      return;
    }
    visited += 1;
    const record = node as Readonly<Record<string, unknown>>;
    if (record.type === "text" && typeof record.text === "string") {
      used = appendBounded(output, record.text, used, maxLength);
    } else if (record.type === "hardBreak") {
      used = appendBounded(output, "\n", used, maxLength);
    }
    if (Array.isArray(record.content)) {
      for (const child of record.content) visit(child, depth + 1);
    }
    if (
      ["paragraph", "heading", "listItem", "blockquote", "codeBlock"].includes(
        record.type as string,
      )
    ) {
      used = appendBounded(output, "\n", used, maxLength);
    }
  };

  visit(value, 0);
  return output.join("").trimEnd().slice(0, maxLength);
}

const jiraNamedSchema = z.object({ name: z.string().optional() }).passthrough();

const rawParentSchema = z
  .object({
    key: z.string().min(1),
    fields: z
      .object({
        summary: z.string().optional(),
        issuetype: jiraNamedSchema.optional(),
        description: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const rawSubtaskSchema = z
  .object({
    id: z.string().min(1),
    key: z.string().min(1),
    fields: z
      .object({
        summary: z.string().optional(),
        status: jiraNamedSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const rawCommentItemSchema = z
  .object({
    id: z.string().min(1),
    author: z.object({ displayName: z.string().optional() }).passthrough().optional(),
    body: z.unknown().optional(),
    created: z.string().optional(),
  })
  .passthrough();

const rawIssueSchema = z
  .object({
    id: z.string().min(1),
    key: z.string().min(1),
    fields: z
      .object({
        summary: z.string().min(1),
        description: z.unknown().optional().nullable(),
        issuetype: jiraNamedSchema.optional(),
        status: jiraNamedSchema.optional(),
        project: z
          .object({ key: z.string().min(1) })
          .passthrough()
          .optional(),
        components: z.array(jiraNamedSchema).optional(),
        labels: z.array(z.string()).optional(),
        parent: rawParentSchema.optional(),
        subtasks: z.array(rawSubtaskSchema).optional(),
        comment: z
          .object({ comments: z.array(rawCommentItemSchema).optional() })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const jiraSearchResponseSchema = z
  .object({
    issues: z.array(rawIssueSchema),
  })
  .passthrough();

export interface FetchJiraTasksOptions {
  readonly baseUrl: string;
  readonly email: string;
  readonly apiToken: string;
  readonly binding: JiraProjectBinding;
  readonly fetcher?: typeof fetch;
}

export function normalizeRawIssue(raw: z.infer<typeof rawIssueSchema>): V2JiraTask {
  const fields = raw.fields;
  const projectKey = fields.project?.key ?? raw.key.split("-")[0].toUpperCase();
  const summary = fields.summary.trim();
  const description = parseAdfOrText(fields.description);
  const issueType = fields.issuetype?.name ?? "Task";
  const status = fields.status?.name ?? "Open";
  const components = (fields.components ?? [])
    .map((c) => c.name?.trim())
    .filter((n): n is string => Boolean(n));
  const labels = (fields.labels ?? []).map((l) => l.trim()).filter(Boolean);

  let parent: JiraParentInfo | undefined;
  if (fields.parent) {
    parent = {
      key: fields.parent.key,
      summary: fields.parent.fields?.summary?.trim() ?? "",
      issueType: fields.parent.fields?.issuetype?.name,
      description: parseAdfOrText(fields.parent.fields?.description, 16_384),
    };
  }

  const subtasks: JiraSubtaskInfo[] = (fields.subtasks ?? []).map((st) => ({
    id: st.id,
    key: st.key,
    summary: st.fields?.summary?.trim() ?? "",
    status: st.fields?.status?.name ?? "Open",
  }));

  const comments: JiraCommentInfo[] = (fields.comment?.comments ?? []).slice(-10).map((c) => ({
    id: c.id,
    author: c.author?.displayName ?? "User",
    body: parseAdfOrText(c.body, 4_096),
    createdAt: c.created ?? new Date().toISOString(),
  }));

  return {
    id: raw.id,
    key: raw.key,
    projectKey,
    summary,
    description,
    issueType,
    status,
    components,
    labels,
    parent,
    subtasks,
    comments,
  };
}

export async function fetchJiraTasks(
  options: FetchJiraTasksOptions,
): Promise<readonly V2JiraTask[]> {
  const { baseUrl, email, apiToken, binding, fetcher = fetch } = options;

  if (!binding.projectKeys || binding.projectKeys.length === 0) {
    throw new JiraClientError("Repository binding has no allowed Jira project keys.");
  }

  if (!email || !apiToken) {
    throw new JiraClientError("Missing Jira credentials (JIRA_EMAIL and JIRA_API_TOKEN required).");
  }

  const cleanBaseUrl = baseUrl.replace(/\/+$/, "");
  const projectClause = binding.projectKeys.map((k) => `"${k}"`).join(", ");
  const jql = `project IN (${projectClause}) AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`;

  const body = JSON.stringify({
    jql,
    fields: [
      "summary",
      "description",
      "issuetype",
      "status",
      "project",
      "components",
      "labels",
      "parent",
      "subtasks",
      "comment",
    ],
    maxResults: 50,
  });

  const authHeader = `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
  const headers = {
    Authorization: authHeader,
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  // Modern Atlassian Jira Cloud uses POST /rest/api/3/search/jql
  let response = await fetcher(`${cleanBaseUrl}/rest/api/3/search/jql`, {
    method: "POST",
    headers,
    body,
  });

  // Fallback to POST /rest/api/3/search if /search/jql is not supported on this instance
  if (response.status === 404 || response.status === 405) {
    response = await fetcher(`${cleanBaseUrl}/rest/api/3/search`, {
      method: "POST",
      headers,
      body,
    });
  }

  if (!response.ok) {
    throw new JiraClientError(
      `Jira API request failed with status ${response.status}: ${response.statusText}`,
    );
  }

  const data: unknown = await response.json();
  const parsed = jiraSearchResponseSchema.safeParse(data);
  if (!parsed.success) {
    throw new JiraClientError(`Invalid Jira response payload: ${parsed.error.message}`);
  }

  const normalized = parsed.data.issues.map(normalizeRawIssue);
  // Filter according to explicit repository binding
  return normalized.filter((task) => validateIssueBinding(task, binding).matched);
}

export function formatTaskHierarchy(tasks: readonly V2JiraTask[]): readonly TaskHierarchyItem[] {
  if (tasks.length === 0) return [];

  const taskMap = new Map<string, V2JiraTask>();
  for (const t of tasks) {
    taskMap.set(t.key, t);
  }

  // Find subtasks whose parents are also in the fetched task list
  const subtaskKeysInList = new Set<string>();
  for (const t of tasks) {
    if (t.parent && taskMap.has(t.parent.key)) {
      subtaskKeysInList.add(t.key);
    }
  }

  const items: TaskHierarchyItem[] = [];
  let currentIndex = 1;

  for (const task of tasks) {
    // If this task is a subtask of another task in the list, skip for now - it will be rendered under its parent
    if (subtaskKeysInList.has(task.key)) continue;

    // Render parent or top-level task
    items.push({
      index: currentIndex++,
      task,
      isSubtask: false,
      parentKey: task.parent?.key,
      displayLine: `[${items.length + 1}] ${task.key}: ${task.summary} (${task.status})`,
    });

    // Render any subtasks that belong to this task and are in the list
    for (const sub of task.subtasks) {
      const subInList = taskMap.get(sub.key);
      if (subInList) {
        items.push({
          index: currentIndex++,
          task: subInList,
          isSubtask: true,
          parentKey: task.key,
          displayLine: `      └─ [${items.length + 1}] ${subInList.key}: ${subInList.summary} (${subInList.status})`,
        });
      }
    }
  }

  return items;
}
