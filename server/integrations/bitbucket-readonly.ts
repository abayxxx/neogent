import { z } from "zod";
import type {
  NormalizedBitbucketComment,
  NormalizedBitbucketCommit,
  NormalizedBitbucketDiff,
  NormalizedBitbucketDiffstat,
  NormalizedBitbucketPullRequest,
  NormalizedBitbucketPullRequestDetail,
  NormalizedBitbucketStatus,
} from "../../shared/contracts.ts";
import { redactValue } from "../jobs/redaction.ts";
import { createPinnedHttpClient, type PinnedHttpClient } from "./http-client.ts";

const BITBUCKET_API_ORIGIN = "https://api.bitbucket.org";
const DEFAULT_DIFF_BYTES = 256 * 1024;
const segment = /^[A-Za-z0-9._-]+$/;

export interface BitbucketRepository {
  readonly uuid: string;
  readonly slug: string;
  readonly name: string;
  readonly fullName: string;
  readonly mainBranch?: string;
  readonly links: { readonly html: string };
}

export interface BitbucketReadonlyOptions {
  readonly workspace: string;
  /** Only these fixed names are read; callers cannot select arbitrary environment variables. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxDiffBytes?: number;
  readonly maxPages?: number;
  readonly maxRetries?: number;
}

export interface BitbucketReadonlyClient {
  readonly listRepositories: (signal?: AbortSignal) => Promise<readonly BitbucketRepository[]>;
  readonly listPullRequests: (
    repository: string,
    state?: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED",
    signal?: AbortSignal,
  ) => Promise<readonly NormalizedBitbucketPullRequest[]>;
  readonly getPullRequest: (
    repository: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) => Promise<NormalizedBitbucketPullRequest>;
  readonly listCommits: (
    repository: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) => Promise<readonly NormalizedBitbucketCommit[]>;
  readonly listComments: (
    repository: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) => Promise<readonly NormalizedBitbucketComment[]>;
  readonly getDiff: (
    repository: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) => Promise<NormalizedBitbucketDiff>;
  readonly listDiffstat: (
    repository: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) => Promise<readonly NormalizedBitbucketDiffstat[]>;
  readonly listCommitStatuses: (
    repository: string,
    commitHash: string,
    signal?: AbortSignal,
  ) => Promise<readonly NormalizedBitbucketStatus[]>;
  readonly getPullRequestDetail: (
    repository: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) => Promise<NormalizedBitbucketPullRequestDetail>;
}

interface TestDependencies {
  readonly fetch: typeof globalThis.fetch;
  readonly apiOrigin: string;
}

const linkSchema = z.object({ href: z.string().url() }).passthrough();
const userSchema = z.object({ display_name: z.string().min(1) }).passthrough();
const branchSchema = z
  .object({ branch: z.object({ name: z.string().min(1) }).passthrough() })
  .passthrough();
const rawPullRequestSchema = z
  .object({
    id: z.number().int().positive(),
    title: z.string().min(1),
    description: z.string().default(""),
    state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]),
    author: userSchema,
    source: branchSchema,
    destination: branchSchema,
    links: z.object({ html: linkSchema }).passthrough(),
    created_on: z.string().datetime({ offset: true }),
    updated_on: z.string().datetime({ offset: true }),
  })
  .passthrough();
const rawRepositorySchema = z
  .object({
    uuid: z.string().min(1),
    slug: z.string().min(1),
    name: z.string().min(1),
    full_name: z.string().min(1),
    mainbranch: z
      .object({ name: z.string().min(1) })
      .passthrough()
      .nullish(),
    links: z.object({ html: linkSchema }).passthrough(),
  })
  .passthrough();
const rawCommitSchema = z
  .object({
    hash: z.string().regex(/^[0-9a-f]{7,64}$/i),
    message: z.string(),
    author: z.object({ raw: z.string().min(1) }).passthrough(),
    date: z.string().datetime({ offset: true }),
    links: z.object({ html: linkSchema }).passthrough(),
  })
  .passthrough();
const rawCommentSchema = z
  .object({
    id: z.number().int().positive(),
    content: z.object({ raw: z.string() }).passthrough(),
    user: userSchema,
    created_on: z.string().datetime({ offset: true }),
    updated_on: z.string().datetime({ offset: true }),
    deleted: z.boolean().optional(),
  })
  .passthrough();
const rawDiffstatSchema = z
  .object({
    status: z.enum(["added", "modified", "removed", "renamed"]),
    lines_added: z.number().int().nonnegative(),
    lines_removed: z.number().int().nonnegative(),
    old: z
      .object({ path: z.string().min(1) })
      .passthrough()
      .nullish(),
    new: z
      .object({ path: z.string().min(1) })
      .passthrough()
      .nullish(),
    binary: z.boolean().optional(),
  })
  .passthrough();
const rawStatusSchema = z
  .object({
    key: z.string().min(1),
    state: z.enum(["SUCCESSFUL", "FAILED", "INPROGRESS", "STOPPED"]),
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    url: z
      .string()
      .url()
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return parsed.protocol === "https:" && !parsed.username && !parsed.password;
        } catch {
          return false;
        }
      })
      .optional(),
    updated_on: z.string().datetime({ offset: true }).optional(),
  })
  .passthrough();
const pageSchema = <T extends z.ZodType>(value: T) =>
  z.object({ values: z.array(value), next: z.string().url().optional() }).passthrough();

function safeSegment(value: string, label: string): string {
  if (!segment.test(value)) throw new TypeError(`${label} is invalid.`);
  return value;
}

function safeId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("Pull request id is invalid.");
  return value;
}

function safeText(value: string): string {
  const redacted = redactValue(value, "externalContent");
  return typeof redacted === "string" ? redacted : "[REDACTED]";
}

async function withCancellation<T>(signal: AbortSignal | undefined, operation: () => Promise<T>) {
  if (signal?.aborted) throw new DOMException("The request was cancelled.", "AbortError");
  try {
    return await operation();
  } catch (error) {
    if (signal?.aborted) throw new DOMException("The request was cancelled.", "AbortError");
    throw error;
  }
}

function safeWebLink(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hostname !== "bitbucket.org"
  ) {
    throw new TypeError("Bitbucket response contained an invalid web link.");
  }
  return safeText(url.toString());
}

function safeExternalHttpsLink(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new TypeError("Bitbucket response contained an invalid status link.");
  }
  return safeText(url.toString());
}

function safePullRequestState(value: unknown): "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED" {
  return z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]).parse(value);
}

function credentials(environment: Readonly<Record<string, string | undefined>>): string {
  const username = environment.BITBUCKET_USERNAME?.trim();
  const appPassword = environment.BITBUCKET_APP_PASSWORD?.trim();
  if (!username || !appPassword || /[\r\n]/.test(username) || /[\r\n]/.test(appPassword)) {
    throw new Error("Bitbucket credentials are unavailable.");
  }
  return `Basic ${Buffer.from(`${username}:${appPassword}`).toString("base64")}`;
}

function normalizePullRequest(
  raw: z.infer<typeof rawPullRequestSchema>,
  workspace: string,
  repository: string,
): NormalizedBitbucketPullRequest {
  return Object.freeze({
    id: raw.id,
    title: safeText(raw.title),
    description: safeText(raw.description),
    state: raw.state,
    author: safeText(raw.author.display_name),
    sourceBranch: safeText(raw.source.branch.name),
    destinationBranch: safeText(raw.destination.branch.name),
    repository: Object.freeze({ workspace, slug: repository }),
    links: Object.freeze({ html: safeWebLink(raw.links.html.href) }),
    createdAt: raw.created_on,
    updatedAt: raw.updated_on,
  });
}

function createClient(
  options: BitbucketReadonlyOptions,
  client: PinnedHttpClient,
  apiOrigin: string,
): BitbucketReadonlyClient {
  const workspace = safeSegment(options.workspace, "Bitbucket workspace");
  const environment = options.environment ?? process.env;
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_DIFF_BYTES;
  if (!Number.isSafeInteger(maxDiffBytes) || maxDiffBytes < 1 || maxDiffBytes > 10 * 1024 * 1024) {
    throw new RangeError("Bitbucket diff size limit is invalid.");
  }
  const authorization = () => credentials(environment);
  const headers = () =>
    Object.freeze({ accept: "application/json", authorization: authorization() });
  const base = `${apiOrigin}/2.0/repositories/${encodeURIComponent(workspace)}`;

  const list = async <T>(
    url: string,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<readonly T[]> =>
    withCancellation(signal, () =>
      client.paginate({
        url,
        headers: headers(),
        signal,
        schema: pageSchema(schema),
        values: (page) => page.values,
        next: (page) => page.next,
        maxPages: options.maxPages,
      }),
    );

  async function listRepositories(signal?: AbortSignal): Promise<readonly BitbucketRepository[]> {
    const values = await list(`${base}?pagelen=50`, rawRepositorySchema, signal);
    return values.map((raw) =>
      Object.freeze({
        uuid: raw.uuid,
        slug: raw.slug,
        name: safeText(raw.name),
        fullName: safeText(raw.full_name),
        ...(raw.mainbranch ? { mainBranch: safeText(raw.mainbranch.name) } : {}),
        links: Object.freeze({ html: safeWebLink(raw.links.html.href) }),
      }),
    );
  }

  async function listPullRequests(
    repositoryValue: string,
    state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED" = "OPEN",
    signal?: AbortSignal,
  ): Promise<readonly NormalizedBitbucketPullRequest[]> {
    const repository = safeSegment(repositoryValue, "Bitbucket repository");
    const url = `${base}/${encodeURIComponent(repository)}/pullrequests?state=${safePullRequestState(state)}&pagelen=50`;
    const values = await list(url, rawPullRequestSchema, signal);
    return values.map((raw) => normalizePullRequest(raw, workspace, repository));
  }

  async function getPullRequest(
    repositoryValue: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ): Promise<NormalizedBitbucketPullRequest> {
    const repository = safeSegment(repositoryValue, "Bitbucket repository");
    const raw = await withCancellation(signal, () =>
      client.json({
        url: `${base}/${encodeURIComponent(repository)}/pullrequests/${safeId(pullRequestId)}`,
        headers: headers(),
        signal,
        schema: rawPullRequestSchema,
      }),
    );
    return normalizePullRequest(raw, workspace, repository);
  }

  async function listCommits(repositoryValue: string, pullRequestId: number, signal?: AbortSignal) {
    const repository = safeSegment(repositoryValue, "Bitbucket repository");
    const values = await list(
      `${base}/${encodeURIComponent(repository)}/pullrequests/${safeId(pullRequestId)}/commits?pagelen=50`,
      rawCommitSchema,
      signal,
    );
    return values.map((raw) =>
      Object.freeze({
        hash: raw.hash,
        message: safeText(raw.message),
        author: safeText(raw.author.raw),
        date: raw.date,
        links: Object.freeze({ html: safeWebLink(raw.links.html.href) }),
      }),
    );
  }

  async function listComments(
    repositoryValue: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) {
    const repository = safeSegment(repositoryValue, "Bitbucket repository");
    const values = await list(
      `${base}/${encodeURIComponent(repository)}/pullrequests/${safeId(pullRequestId)}/comments?pagelen=50`,
      rawCommentSchema,
      signal,
    );
    return values
      .filter((raw) => raw.deleted !== true)
      .map((raw) =>
        Object.freeze({
          id: raw.id,
          content: safeText(raw.content.raw),
          author: safeText(raw.user.display_name),
          createdAt: raw.created_on,
          updatedAt: raw.updated_on,
        }),
      );
  }

  async function getDiff(repositoryValue: string, pullRequestId: number, signal?: AbortSignal) {
    const repository = safeSegment(repositoryValue, "Bitbucket repository");
    const text = await withCancellation(signal, () =>
      client.text({
        url: `${base}/${encodeURIComponent(repository)}/pullrequests/${safeId(pullRequestId)}/diff`,
        headers: Object.freeze({ accept: "text/plain", authorization: authorization() }),
        signal,
        maxResponseBytes: maxDiffBytes,
      }),
    );
    const redacted = safeText(text);
    return Object.freeze({
      text: redacted,
      isBinary: /^Binary files |^GIT binary patch$/m.test(redacted),
      truncated: false,
    });
  }

  async function listDiffstat(
    repositoryValue: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) {
    const repository = safeSegment(repositoryValue, "Bitbucket repository");
    const values = await list(
      `${base}/${encodeURIComponent(repository)}/pullrequests/${safeId(pullRequestId)}/diffstat?pagelen=50`,
      rawDiffstatSchema,
      signal,
    );
    return values.map((raw) => {
      const path = raw.new?.path ?? raw.old?.path;
      if (!path) throw new TypeError("Bitbucket diffstat path is invalid.");
      return Object.freeze({
        path: safeText(path),
        ...(raw.old?.path && raw.old.path !== path ? { previousPath: safeText(raw.old.path) } : {}),
        status: raw.status,
        linesAdded: raw.lines_added,
        linesRemoved: raw.lines_removed,
        isBinary: raw.binary ?? false,
      });
    });
  }

  async function listCommitStatuses(
    repositoryValue: string,
    commitHash: string,
    signal?: AbortSignal,
  ) {
    const repository = safeSegment(repositoryValue, "Bitbucket repository");
    const hash = safeSegment(commitHash, "Commit hash");
    if (!/^[0-9a-f]{7,64}$/i.test(hash)) throw new TypeError("Commit hash is invalid.");
    const values = await list(
      `${base}/${encodeURIComponent(repository)}/commit/${hash}/statuses?pagelen=50`,
      rawStatusSchema,
      signal,
    );
    return values.map((raw) =>
      Object.freeze({
        key: safeText(raw.key),
        state: raw.state,
        ...(raw.name ? { name: safeText(raw.name) } : {}),
        ...(raw.description !== undefined ? { description: safeText(raw.description) } : {}),
        ...(raw.url ? { url: safeExternalHttpsLink(raw.url) } : {}),
        ...(raw.updated_on ? { updatedAt: raw.updated_on } : {}),
      }),
    );
  }

  async function getPullRequestDetail(
    repository: string,
    pullRequestId: number,
    signal?: AbortSignal,
  ) {
    const [pullRequest, commits, comments, diffstat] = await Promise.all([
      getPullRequest(repository, pullRequestId, signal),
      listCommits(repository, pullRequestId, signal),
      listComments(repository, pullRequestId, signal),
      listDiffstat(repository, pullRequestId, signal),
    ]);
    const firstCommit = commits[0];
    const statuses = firstCommit
      ? await listCommitStatuses(repository, firstCommit.hash, signal)
      : [];
    return Object.freeze({ ...pullRequest, commits, comments, statuses, diffstat });
  }

  return Object.freeze({
    listRepositories,
    listPullRequests,
    getPullRequest,
    listCommits,
    listComments,
    getDiff,
    listDiffstat,
    listCommitStatuses,
    getPullRequestDetail,
  });
}

export function createBitbucketReadonlyClient(
  options: BitbucketReadonlyOptions,
): BitbucketReadonlyClient {
  return createClient(
    options,
    createPinnedHttpClient({
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      maxPages: options.maxPages,
      maxRetries: options.maxRetries,
    }),
    BITBUCKET_API_ORIGIN,
  );
}

/** Local wire-fake seam. Production callers must use createBitbucketReadonlyClient. */
export function createBitbucketReadonlyClientForTesting(
  options: BitbucketReadonlyOptions,
  dependencies: TestDependencies,
): BitbucketReadonlyClient {
  const client = createPinnedHttpClient({
    fetch: dependencies.fetch,
    originPolicy: { allowedOrigins: [dependencies.apiOrigin] },
    timeoutMs: options.timeoutMs,
    maxResponseBytes: options.maxResponseBytes,
    maxPages: options.maxPages,
    maxRetries: options.maxRetries,
  });
  return createClient(options, client, dependencies.apiOrigin);
}
