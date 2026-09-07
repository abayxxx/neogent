import { z } from "zod";
import type { NormalizedBitbucketPullRequest } from "../../shared/contracts.ts";
import type { ApprovalBinding, JsonObject } from "../jobs/approval.ts";
import { redactValue } from "../jobs/redaction.ts";
import { consumeProtectedActionAuthorization } from "./authorization.ts";
import type { BranchProofVerifier, CompletedJiraBranchProof } from "./bitbucket-branch-proof.ts";

export type { CompletedJiraBranchProof } from "./bitbucket-branch-proof.ts";

import { createRestrictedGitPushRunner } from "./bitbucket-git-push.ts";
import { createPinnedHttpClient, type PinnedHttpClient } from "./http-client.ts";

const BITBUCKET_API_ORIGIN = "https://api.bitbucket.org";
const safeSegmentPattern = /^[A-Za-z0-9._-]+$/;
const safeBranchPattern = /^(?!-)(?!.*(?:\.\.|@\{|[~^:?*[\\]))[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

export interface CreatePullRequestInput {
  readonly title: string;
  readonly description: string;
  readonly destinationBranch: string;
}

export interface GitPushResult {
  readonly branch: string;
  readonly head: string;
}

export interface GitArgumentRunner {
  readonly run: (
    program: "git",
    args: readonly string[],
    options: { readonly cwd: string; readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

export interface BitbucketActionOptions {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly proofVerifier: BranchProofVerifier;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface BitbucketProtectedActions {
  readonly pushBranch: (
    proof: unknown,
    authorization: unknown,
    requestId?: string,
    signal?: AbortSignal,
  ) => Promise<GitPushResult>;
  readonly createPullRequest: (
    proof: unknown,
    input: unknown,
    authorization: unknown,
    requestId?: string,
    signal?: AbortSignal,
  ) => Promise<NormalizedBitbucketPullRequest>;
}

interface TestDependencies {
  readonly fetch: typeof globalThis.fetch;
  readonly apiOrigin: string;
  readonly git: GitArgumentRunner;
}

const completedProofSchema = z
  .object({
    schema: z.literal("neogent.completed-jira-branch.v2"),
    jobId: z.string().trim().min(1).max(256),
    issueKey: z.string().regex(/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]*$/),
    workspace: z.string().regex(safeSegmentPattern),
    repository: z.string().regex(safeSegmentPattern),
    worktreePath: z.string().trim().min(1).max(4096),
    worktreeHead: z.string().regex(/^[0-9a-f]{40,64}$/i),
    sourceBranch: z.string().regex(safeBranchPattern),
    effectiveRemote: z.string().min(1).max(2_048),
  })
  .strict();
const createPullRequestInputSchema = z
  .object({
    title: z.string().trim().min(1).max(255),
    description: z.string().max(32_768),
    destinationBranch: z.string().regex(safeBranchPattern),
  })
  .strict();
const linkSchema = z.object({ href: z.string().url() }).passthrough();
const rawPullRequestSchema = z
  .object({
    id: z.number().int().positive(),
    title: z.string().min(1),
    description: z.string().default(""),
    state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]),
    author: z.object({ display_name: z.string().min(1) }).passthrough(),
    source: z.object({ branch: z.object({ name: z.string().min(1) }).passthrough() }).passthrough(),
    destination: z
      .object({ branch: z.object({ name: z.string().min(1) }).passthrough() })
      .passthrough(),
    links: z.object({ html: linkSchema }).passthrough(),
    created_on: z.string().datetime({ offset: true }),
    updated_on: z.string().datetime({ offset: true }),
  })
  .passthrough();

function parseProof(value: unknown): CompletedJiraBranchProof {
  const parsed = completedProofSchema.safeParse(value);
  if (!parsed.success) throw new TypeError("Completed Jira branch proof is invalid.");
  return parsed.data;
}

function parseInput(value: unknown): CreatePullRequestInput {
  const parsed = createPullRequestInputSchema.safeParse(value);
  if (!parsed.success) throw new TypeError("New pull request input is invalid.");
  return parsed.data;
}

function requestIdentifier(
  value: string | undefined,
  proof: CompletedJiraBranchProof,
  action: string,
) {
  const resolved = value ?? `${proof.jobId}:${action}`;
  if (!/^[A-Za-z0-9._:-]{1,256}$/.test(resolved)) throw new TypeError("Request id is invalid.");
  return resolved;
}

function fixedCredentials(environment: Readonly<Record<string, string | undefined>>): string {
  const username = environment.BITBUCKET_USERNAME?.trim();
  const password = environment.BITBUCKET_APP_PASSWORD?.trim();
  if (!username || !password || /[\r\n]/.test(username) || /[\r\n]/.test(password)) {
    throw new Error("Bitbucket credentials are unavailable.");
  }
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function safeText(value: string): string {
  const result = redactValue(value, "externalContent");
  return typeof result === "string" ? result : "[REDACTED]";
}

function safeWebLink(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "bitbucket.org" ||
    url.username ||
    url.password
  ) {
    throw new TypeError("Bitbucket response contained an invalid web link.");
  }
  return safeText(url.toString());
}

export function createPushBinding(requestId: string, proofValue: unknown): ApprovalBinding {
  const proof = parseProof(proofValue);
  const payload: JsonObject = Object.freeze({
    issueKey: proof.issueKey,
    repository: proof.repository,
    sourceBranch: proof.sourceBranch,
    workspace: proof.workspace,
  });
  return Object.freeze({
    jobId: proof.jobId,
    requestId: requestIdentifier(requestId, proof, "push"),
    action: "push",
    target: `bitbucket:${proof.workspace}/${proof.repository}:${proof.sourceBranch}`,
    payload,
    worktreeHead: proof.worktreeHead,
  });
}

export function createCreatePullRequestBinding(
  requestId: string,
  proofValue: unknown,
  inputValue: unknown,
): ApprovalBinding {
  const proof = parseProof(proofValue);
  const input = parseInput(inputValue);
  const payload: JsonObject = Object.freeze({
    closeSourceBranch: false,
    description: input.description,
    destinationBranch: input.destinationBranch,
    issueKey: proof.issueKey,
    sourceBranch: proof.sourceBranch,
    title: input.title,
  });
  return Object.freeze({
    jobId: proof.jobId,
    requestId: requestIdentifier(requestId, proof, "create-pr"),
    action: "create_pull_request",
    target: `bitbucket:${proof.workspace}/${proof.repository}:new-pr:${proof.sourceBranch}->${input.destinationBranch}`,
    payload,
    worktreeHead: proof.worktreeHead,
  });
}

function createActions(
  options: BitbucketActionOptions,
  git: GitArgumentRunner,
  client: PinnedHttpClient,
  apiOrigin: string,
): BitbucketProtectedActions {
  const environment = options.environment ?? process.env;

  async function pushBranch(
    proofValue: unknown,
    authorization: unknown,
    requestId?: string,
    signal?: AbortSignal,
  ): Promise<GitPushResult> {
    const proof = await options.proofVerifier.verify(proofValue);
    const binding = createPushBinding(requestIdentifier(requestId, proof, "push"), proof);
    consumeProtectedActionAuthorization(authorization, binding);
    const result = await git.run(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "core.askPass=",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "protocol.ssh.allow=always",
        "push",
        "--porcelain",
        "--no-verify",
        proof.effectiveRemote,
        `${proof.worktreeHead}:refs/heads/${proof.sourceBranch}`,
      ],
      { cwd: proof.worktreePath, signal, timeoutMs: options.timeoutMs },
    );
    if (result.exitCode !== 0) throw new Error("Bitbucket branch push failed.");
    return Object.freeze({ branch: proof.sourceBranch, head: proof.worktreeHead });
  }

  async function createPullRequest(
    proofValue: unknown,
    inputValue: unknown,
    authorization: unknown,
    requestId?: string,
    signal?: AbortSignal,
  ): Promise<NormalizedBitbucketPullRequest> {
    const proof = await options.proofVerifier.verify(proofValue);
    const input = parseInput(inputValue);
    const binding = createCreatePullRequestBinding(
      requestIdentifier(requestId, proof, "create-pr"),
      proof,
      input,
    );
    const requestBody = JSON.stringify({
      title: input.title,
      description: input.description,
      source: { branch: { name: proof.sourceBranch } },
      destination: { branch: { name: input.destinationBranch } },
      close_source_branch: false,
    });
    const authorizationHeader = fixedCredentials(environment);
    consumeProtectedActionAuthorization(authorization, binding);
    const raw = await client.json({
      url: `${apiOrigin}/2.0/repositories/${encodeURIComponent(proof.workspace)}/${encodeURIComponent(proof.repository)}/pullrequests`,
      method: "POST",
      headers: Object.freeze({
        accept: "application/json",
        authorization: authorizationHeader,
        "content-type": "application/json",
      }),
      body: requestBody,
      signal,
      schema: rawPullRequestSchema,
    });
    return Object.freeze({
      id: raw.id,
      title: safeText(raw.title),
      description: safeText(raw.description),
      state: raw.state,
      author: safeText(raw.author.display_name),
      sourceBranch: safeText(raw.source.branch.name),
      destinationBranch: safeText(raw.destination.branch.name),
      repository: Object.freeze({ workspace: proof.workspace, slug: proof.repository }),
      links: Object.freeze({ html: safeWebLink(raw.links.html.href) }),
      createdAt: raw.created_on,
      updatedAt: raw.updated_on,
    });
  }

  return Object.freeze({ pushBranch, createPullRequest });
}

export function createBitbucketActions(options: BitbucketActionOptions): BitbucketProtectedActions {
  return createActions(
    options,
    createRestrictedGitPushRunner(),
    createPinnedHttpClient({
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      maxRetries: 0,
    }),
    BITBUCKET_API_ORIGIN,
  );
}

/** Local wire-fake seam. Production callers must use createBitbucketActions. */
export function createBitbucketActionsForTesting(
  options: BitbucketActionOptions,
  dependencies: TestDependencies,
): BitbucketProtectedActions {
  return createActions(
    options,
    dependencies.git,
    createPinnedHttpClient({
      fetch: dependencies.fetch,
      originPolicy: { allowedOrigins: [dependencies.apiOrigin] },
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      maxRetries: 0,
    }),
    dependencies.apiOrigin,
  );
}
