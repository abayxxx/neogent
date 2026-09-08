import { z } from "zod";
import type { NormalizedJiraIssue } from "../../shared/contracts.ts";
import type { ApprovalBinding, JsonObject } from "../jobs/approval.ts";
import {
  consumeProtectedActionAuthorization,
  type ProtectedActionAuthorization,
} from "./authorization.ts";
import {
  createPinnedHttpClient,
  HttpPayloadError,
  HttpRemoteError,
  HttpTimeoutError,
  type PinnedHttpClient,
  type PinnedHttpClientOptions,
} from "./http-client.ts";

export const DEFAULT_JIRA_JQL =
  "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";

export const JIRA_SELECTED_FIELDS = [
  "summary",
  "description",
  "issuetype",
  "status",
  "project",
  "components",
  "labels",
  "assignee",
  "updated",
] as const;

const MAX_JQL_LENGTH = 10_000;
const MAX_DESCRIPTION_LENGTH = 16_000;
const MAX_ADF_NODES = 5_000;
const MAX_ADF_DEPTH = 32;
const MAX_PAGES = 20;
const PAGE_SIZE = 50;
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,127}-[1-9][0-9]{0,19}$/;
const TRANSITION_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const CLOUD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TENANT_BASE_PATTERN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net\/?$/iu;
const OAUTH_BASE_PATTERN =
  /^https:\/\/api\.atlassian\.com\/ex\/jira\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/iu;

const namedValueSchema = z.object({ name: z.string().min(1) }).passthrough();
const rawIssueSchema = z
  .object({
    id: z.string().min(1),
    key: z.string().regex(ISSUE_KEY_PATTERN),
    fields: z
      .object({
        summary: z.string().min(1),
        description: z.unknown().optional().nullable(),
        issuetype: namedValueSchema,
        status: namedValueSchema,
        project: z.object({ key: z.string().min(1) }).passthrough(),
        components: z.array(namedValueSchema),
        labels: z.array(z.string().min(1)),
        assignee: z
          .object({ accountId: z.string().min(1) })
          .passthrough()
          .optional()
          .nullable(),
        updated: z.string().min(1),
      })
      .passthrough(),
  })
  .passthrough();

const searchPageSchema = z
  .object({
    issues: z.array(rawIssueSchema),
    nextPageToken: z.string().min(1).optional(),
  })
  .passthrough();

const commentResultSchema = z.object({ id: z.string().min(1) }).passthrough();
const transitionsResultSchema = z
  .object({
    transitions: z.array(
      z
        .object({
          id: z.string().regex(TRANSITION_ID_PATTERN),
          name: z.string().min(1),
          to: z.object({ name: z.string().min(1) }).passthrough(),
        })
        .passthrough(),
    ),
  })
  .passthrough();
type RawIssue = z.infer<typeof rawIssueSchema>;

export class JiraError extends Error {
  constructor(message = "Jira request failed.") {
    super(message);
    this.name = "JiraError";
  }
}

export class JiraCredentialError extends JiraError {
  constructor() {
    super("Jira credentials are unavailable or invalid.");
    this.name = "JiraCredentialError";
  }
}

export class JiraAuthenticationError extends JiraError {
  constructor() {
    super("Jira authentication failed.");
    this.name = "JiraAuthenticationError";
  }
}

export class JiraPermissionError extends JiraError {
  constructor() {
    super("Jira denied this operation.");
    this.name = "JiraPermissionError";
  }
}

export class JiraRateLimitError extends JiraError {
  constructor() {
    super("Jira rate limit was reached after bounded retries.");
    this.name = "JiraRateLimitError";
  }
}

export class JiraPayloadError extends JiraError {
  constructor() {
    super("Jira returned malformed data.");
    this.name = "JiraPayloadError";
  }
}

export class JiraAuthorizationError extends JiraError {
  constructor() {
    super("Jira protected action authorization is invalid or stale.");
    this.name = "JiraAuthorizationError";
  }
}

export type JiraCredential =
  | { readonly kind: "basic"; readonly email: string; readonly apiToken: string }
  | {
      readonly kind: "oauth";
      readonly resolveBearerToken: (signal?: AbortSignal) => Promise<string>;
    };

export interface JiraEnvironment {
  readonly JIRA_EMAIL?: string;
  readonly JIRA_API_TOKEN?: string;
}

export interface JiraSearchOptions {
  readonly jql?: string;
  readonly signal?: AbortSignal;
}

export interface JiraReadClient {
  readonly searchIssues: (options?: JiraSearchOptions) => Promise<readonly NormalizedJiraIssue[]>;
  readonly getIssue: (issueKey: string, signal?: AbortSignal) => Promise<NormalizedJiraIssue>;
  readonly listTransitions: (
    issueKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly JiraTransition[]>;
}

export interface JiraTransition {
  readonly id: string;
  readonly name: string;
  readonly toStatus: string;
}

export interface JiraCommentRequest {
  readonly jobId: string;
  readonly requestId: string;
  readonly worktreeHead: string;
  readonly issueKey: string;
  readonly body: string;
}

export interface JiraTransitionRequest {
  readonly jobId: string;
  readonly requestId: string;
  readonly worktreeHead: string;
  readonly issueKey: string;
  readonly transitionId: string;
}

export interface JiraCommentCapability {
  readonly addComment: (
    request: JiraCommentRequest,
    authorization: ProtectedActionAuthorization,
    signal?: AbortSignal,
  ) => Promise<{ readonly id: string }>;
}

export interface JiraTransitionCapability {
  readonly transitionIssue: (
    request: JiraTransitionRequest,
    authorization: ProtectedActionAuthorization,
    signal?: AbortSignal,
  ) => Promise<{ readonly transitioned: true }>;
}

export interface JiraClient {
  readonly read: JiraReadClient;
  readonly comments: JiraCommentCapability;
  readonly transitions: JiraTransitionCapability;
}

export interface JiraClientOptions {
  readonly baseUrl: string;
  /** Required for human-facing links when baseUrl is the OAuth API resource URL. */
  readonly browseBaseUrl?: string;
  readonly credentials: JiraCredential;
  readonly transport?: PinnedHttpClientOptions;
}

function validSecret(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value.trim() === value &&
    value.length > 0 &&
    value.length <= 4_096 &&
    !/[\r\n]/u.test(value)
  );
}

/** Reads only the fixed credential names; callers cannot select an arbitrary environment variable. */
export function resolveJiraApiTokenCredential(
  environment: JiraEnvironment = process.env,
): JiraCredential {
  if (!validSecret(environment.JIRA_EMAIL) || !validSecret(environment.JIRA_API_TOKEN)) {
    throw new JiraCredentialError();
  }
  return Object.freeze({
    kind: "basic" as const,
    email: environment.JIRA_EMAIL,
    apiToken: environment.JIRA_API_TOKEN,
  });
}

function normalizedBaseUrl(value: string, allowedTestOrigins: readonly string[] = []): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new JiraPayloadError();
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new JiraPayloadError();
  }
  const tenantBase = TENANT_BASE_PATTERN.test(value);
  const oauthMatch = OAUTH_BASE_PATTERN.exec(value);
  const oauthResource = oauthMatch !== null && CLOUD_ID_PATTERN.test(oauthMatch[1] ?? "");
  // Local HTTP origins exist solely for injected wire tests. Production callers have no
  // allowedTestOrigins and therefore cannot weaken the exact Jira Cloud URL grammar.
  const injectedTestBase =
    allowedTestOrigins.includes(parsed.origin) &&
    parsed.protocol === "http:" &&
    ["127.0.0.1", "::1", "localhost"].includes(parsed.hostname) &&
    parsed.pathname === "/" &&
    (value === parsed.origin || value === `${parsed.origin}/`);
  if (!tenantBase && !oauthResource && !injectedTestBase) throw new JiraPayloadError();
  if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
  return parsed;
}

function normalizedBrowseBaseUrl(value: string, allowedTestOrigins: readonly string[] = []): URL {
  const parsed = normalizedBaseUrl(value, allowedTestOrigins);
  if (parsed.pathname !== "/") throw new JiraPayloadError();
  return parsed;
}

function validJql(value: string | undefined): string {
  const jql = value ?? DEFAULT_JIRA_JQL;
  if (jql.trim() !== jql || jql.length === 0 || jql.length > MAX_JQL_LENGTH || jql.includes("\0")) {
    throw new JiraPayloadError();
  }
  return jql;
}

function validIssueKey(value: string): string {
  if (!ISSUE_KEY_PATTERN.test(value)) throw new JiraPayloadError();
  return value;
}

function appendBounded(target: string[], text: string, used: number): number {
  if (used >= MAX_DESCRIPTION_LENGTH) return used;
  const part = text.slice(0, MAX_DESCRIPTION_LENGTH - used);
  target.push(part);
  return used + part.length;
}

function adfToText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.slice(0, MAX_DESCRIPTION_LENGTH);
  if (typeof value !== "object" || Array.isArray(value)) throw new JiraPayloadError();

  const output: string[] = [];
  let visited = 0;
  let used = 0;
  const visit = (node: unknown, depth: number): void => {
    if (used >= MAX_DESCRIPTION_LENGTH || visited >= MAX_ADF_NODES) return;
    if (depth > MAX_ADF_DEPTH || node === null || typeof node !== "object" || Array.isArray(node)) {
      throw new JiraPayloadError();
    }
    visited += 1;
    const record = node as Readonly<Record<string, unknown>>;
    if (typeof record.type !== "string") throw new JiraPayloadError();
    if (record.type === "text") {
      if (typeof record.text !== "string") throw new JiraPayloadError();
      used = appendBounded(output, record.text, used);
    } else if (record.type === "hardBreak") {
      used = appendBounded(output, "\n", used);
    }
    if (record.content !== undefined) {
      if (!Array.isArray(record.content)) throw new JiraPayloadError();
      for (const child of record.content) visit(child, depth + 1);
    }
    if (["paragraph", "heading", "listItem", "blockquote", "codeBlock"].includes(record.type)) {
      used = appendBounded(output, "\n", used);
    }
  };
  visit(value, 0);
  return output.join("").trimEnd().slice(0, MAX_DESCRIPTION_LENGTH);
}

function normalizeIssue(issue: RawIssue, baseUrl: URL): NormalizedJiraIssue {
  const updated = new Date(issue.fields.updated);
  if (Number.isNaN(updated.valueOf())) throw new JiraPayloadError();
  return Object.freeze({
    id: issue.id,
    key: issue.key,
    projectKey: issue.fields.project.key,
    summary: issue.fields.summary,
    description: adfToText(issue.fields.description),
    issueType: issue.fields.issuetype.name,
    status: issue.fields.status.name,
    components: Object.freeze(issue.fields.components.map(({ name }) => name)),
    labels: Object.freeze([...issue.fields.labels]),
    ...(issue.fields.assignee ? { assigneeAccountId: issue.fields.assignee.accountId } : {}),
    updatedAt: updated.toISOString(),
    browseUrl: new URL(`/browse/${encodeURIComponent(issue.key)}`, baseUrl).toString(),
  });
}

function coalesceIssues(issues: readonly NormalizedJiraIssue[]): readonly NormalizedJiraIssue[] {
  const byKey = new Map<string, NormalizedJiraIssue>();
  for (const candidate of issues) {
    const existing = byKey.get(candidate.key);
    if (
      existing === undefined ||
      candidate.updatedAt > existing.updatedAt ||
      (candidate.updatedAt === existing.updatedAt && candidate.id > existing.id)
    ) {
      byKey.set(candidate.key, candidate);
    }
  }
  return Object.freeze(
    [...byKey.values()].sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.key.localeCompare(right.key),
    ),
  );
}

function commentDocument(body: string): JsonObject {
  if (
    body.trim() !== body ||
    body.length === 0 ||
    body.length > MAX_DESCRIPTION_LENGTH ||
    body.includes("\0")
  ) {
    throw new JiraPayloadError();
  }
  return Object.freeze({
    type: "doc",
    version: 1,
    content: Object.freeze([
      Object.freeze({
        type: "paragraph",
        content: Object.freeze([Object.freeze({ type: "text", text: body })]),
      }),
    ]),
  });
}

export function jiraCommentBinding(request: JiraCommentRequest): ApprovalBinding {
  const issueKey = validIssueKey(request.issueKey);
  return Object.freeze({
    jobId: request.jobId,
    requestId: request.requestId,
    action: "comment_jira",
    target: issueKey,
    payload: Object.freeze({ body: commentDocument(request.body) }),
    worktreeHead: request.worktreeHead,
  });
}

export function jiraTransitionBinding(request: JiraTransitionRequest): ApprovalBinding {
  const issueKey = validIssueKey(request.issueKey);
  if (!TRANSITION_ID_PATTERN.test(request.transitionId)) throw new JiraPayloadError();
  return Object.freeze({
    jobId: request.jobId,
    requestId: request.requestId,
    action: "transition_jira",
    target: issueKey,
    payload: Object.freeze({ transition: Object.freeze({ id: request.transitionId }) }),
    worktreeHead: request.worktreeHead,
  });
}

function boundedCredentialTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value)) return 15_000;
  return Math.min(Math.max(value, 1), 60_000);
}

function cancellationError(): DOMException {
  return new DOMException("The request was cancelled.", "AbortError");
}

async function resolveOAuthToken(
  resolver: (signal?: AbortSignal) => Promise<string>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string> {
  if (signal?.aborted) throw cancellationError();
  const resolverController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => {
        resolverController.abort();
        reject(new HttpTimeoutError());
      }, timeoutMs);
      abortListener = () => {
        resolverController.abort();
        reject(cancellationError());
      };
      signal?.addEventListener("abort", abortListener, { once: true });
      Promise.resolve()
        .then(() => resolver(resolverController.signal))
        .then(resolve, reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (abortListener) signal?.removeEventListener("abort", abortListener);
  }
}

async function authorizationHeader(
  credentials: JiraCredential,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string> {
  if (credentials.kind === "basic") {
    if (!validSecret(credentials.email) || !validSecret(credentials.apiToken))
      throw new JiraCredentialError();
    return `Basic ${Buffer.from(`${credentials.email}:${credentials.apiToken}`, "utf8").toString("base64")}`;
  }
  let token: string;
  try {
    token = await resolveOAuthToken(credentials.resolveBearerToken, signal, timeoutMs);
  } catch (error) {
    if (error instanceof HttpTimeoutError || signal?.aborted) {
      throw error;
    }
    throw new JiraCredentialError();
  }
  if (!validSecret(token)) throw new JiraCredentialError();
  return `Bearer ${token}`;
}

function mapJiraError(error: unknown): never {
  if (error instanceof JiraError) throw error;
  if (error instanceof HttpPayloadError) throw new JiraPayloadError();
  if (error instanceof HttpRemoteError) {
    if (error.status === 401) throw new JiraAuthenticationError();
    if (error.status === 403) throw new JiraPermissionError();
    if (error.status === 429) throw new JiraRateLimitError();
  }
  throw error;
}

async function jiraJson<T>(
  transport: PinnedHttpClient,
  request: Parameters<PinnedHttpClient["json"]>[0] & { readonly schema: z.ZodType<T> },
): Promise<T> {
  try {
    return await transport.json(request);
  } catch (error) {
    if (request.signal?.aborted) throw new DOMException("The request was cancelled.", "AbortError");
    return mapJiraError(error);
  }
}

export function createJiraClient(options: JiraClientOptions): JiraClient {
  const allowedTestOrigins = options.transport?.originPolicy?.allowedOrigins ?? [];
  const baseUrl = normalizedBaseUrl(options.baseUrl, allowedTestOrigins);
  const usesOAuthResource =
    baseUrl.hostname === "api.atlassian.com" && baseUrl.pathname.startsWith("/ex/jira/");
  if ((options.credentials.kind === "oauth") !== usesOAuthResource) throw new JiraPayloadError();
  const browseBaseUrl = options.browseBaseUrl
    ? normalizedBrowseBaseUrl(options.browseBaseUrl, allowedTestOrigins)
    : normalizedBrowseBaseUrl(options.baseUrl, allowedTestOrigins);
  const readTransport = createPinnedHttpClient(options.transport);
  // Writes deliberately use a distinct transport with retries forced off.
  const writeTransport = createPinnedHttpClient({ ...options.transport, maxRetries: 0 });
  const credentialTimeoutMs = boundedCredentialTimeout(options.transport?.timeoutMs);
  const endpoint = (path: string): string => new URL(path, baseUrl).toString();
  const headers = async (signal?: AbortSignal): Promise<Readonly<Record<string, string>>> => ({
    accept: "application/json",
    "content-type": "application/json",
    authorization: await authorizationHeader(options.credentials, signal, credentialTimeoutMs),
  });
  const consumeAuthorization = (
    authorization: ProtectedActionAuthorization,
    binding: ApprovalBinding,
  ): void => {
    try {
      consumeProtectedActionAuthorization(authorization, binding);
    } catch {
      throw new JiraAuthorizationError();
    }
  };

  const read: JiraReadClient = Object.freeze({
    async searchIssues(searchOptions: JiraSearchOptions = {}) {
      const jql = validJql(searchOptions.jql);
      const normalized: NormalizedJiraIssue[] = [];
      let nextPageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const body = {
          jql,
          fields: [...JIRA_SELECTED_FIELDS],
          maxResults: PAGE_SIZE,
          ...(nextPageToken ? { nextPageToken } : {}),
        };
        const result = await jiraJson(readTransport, {
          url: endpoint("rest/api/3/search/jql"),
          method: "POST",
          headers: await headers(searchOptions.signal),
          body: JSON.stringify(body),
          signal: searchOptions.signal,
          schema: searchPageSchema,
        });
        normalized.push(...result.issues.map((item) => normalizeIssue(item, browseBaseUrl)));
        nextPageToken = result.nextPageToken;
        if (!nextPageToken) return coalesceIssues(normalized);
      }
      throw new JiraPayloadError();
    },

    async getIssue(issueKey: string, signal?: AbortSignal) {
      const key = validIssueKey(issueKey);
      const fields = encodeURIComponent(JIRA_SELECTED_FIELDS.join(","));
      const result = await jiraJson(readTransport, {
        url: endpoint(`rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}`),
        method: "GET",
        headers: await headers(signal),
        signal,
        schema: rawIssueSchema,
      });
      return normalizeIssue(result, browseBaseUrl);
    },

    async listTransitions(issueKey: string, signal?: AbortSignal) {
      const key = validIssueKey(issueKey);
      const result = await jiraJson(readTransport, {
        url: endpoint(`rest/api/3/issue/${encodeURIComponent(key)}/transitions`),
        method: "GET",
        headers: await headers(signal),
        signal,
        schema: transitionsResultSchema,
      });
      return Object.freeze(
        result.transitions.map((transition) =>
          Object.freeze({ id: transition.id, name: transition.name, toStatus: transition.to.name }),
        ),
      );
    },
  });

  const comments: JiraCommentCapability = Object.freeze({
    async addComment(
      request: JiraCommentRequest,
      authorization: ProtectedActionAuthorization,
      signal?: AbortSignal,
    ) {
      const binding = jiraCommentBinding(request);
      // Consume before credential resolution because an OAuth resolver may itself perform
      // network I/O. Any resolver/transport ambiguity burns the one-shot authorization and
      // requires a freshly approved action before another attempt.
      consumeAuthorization(authorization, binding);
      const requestHeaders = await headers(signal);
      const result = await jiraJson(writeTransport, {
        url: endpoint(`rest/api/3/issue/${encodeURIComponent(request.issueKey)}/comment`),
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(binding.payload),
        signal,
        schema: commentResultSchema,
      });
      return Object.freeze({ id: result.id });
    },
  });

  const transitions: JiraTransitionCapability = Object.freeze({
    async transitionIssue(
      request: JiraTransitionRequest,
      authorization: ProtectedActionAuthorization,
      signal?: AbortSignal,
    ) {
      const binding = jiraTransitionBinding(request);
      consumeAuthorization(authorization, binding);
      const requestHeaders = await headers(signal);
      try {
        await writeTransport.text({
          url: endpoint(`rest/api/3/issue/${encodeURIComponent(request.issueKey)}/transitions`),
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify(binding.payload),
          signal,
        });
      } catch (error) {
        mapJiraError(error);
      }
      return Object.freeze({ transitioned: true as const });
    },
  });

  return Object.freeze({ read, comments, transitions });
}
