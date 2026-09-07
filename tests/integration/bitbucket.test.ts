import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBitbucketActionsForTesting,
  createCreatePullRequestBinding,
} from "../../server/integrations/bitbucket-actions.ts";
import { createBranchProofVerifier } from "../../server/integrations/bitbucket-branch-proof.ts";
import {
  type BitbucketReadonlyClient,
  createBitbucketReadonlyClientForTesting,
} from "../../server/integrations/bitbucket-readonly.ts";
import {
  HttpPayloadError,
  HttpRedirectError,
  HttpRemoteError,
  HttpResponseTooLargeError,
  HttpTimeoutError,
  HttpTransportError,
} from "../../server/integrations/http-client.ts";
import { durablyAuthorize } from "../support/protected-authorization.ts";

interface ObservedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorizationPresent: boolean;
  readonly body: string;
}

const servers: ReturnType<typeof createServer>[] = [];
const temporaryDirectories: string[] = [];
const execFileAsync = promisify(execFile);
const environment = {
  BITBUCKET_USERNAME: "wire-user",
  BITBUCKET_APP_PASSWORD: ["wire", "app", "password"].join("-"),
};
const proof = {
  schema: "neogent.completed-jira-branch.v2" as const,
  jobId: "job-6",
  issueKey: "APP-6",
  workspace: "acme",
  repository: "widget",
  worktreePath: "/tmp/neogent-app-6",
  worktreeHead: "abcdef1234567890abcdef1234567890abcdef12",
  sourceBranch: "neogent/app-6",
  effectiveRemote: "https://bitbucket.org/acme/widget.git",
};

function proofVerifier() {
  return {
    issue: vi.fn().mockResolvedValue(proof),
    verify: vi.fn(async (value: unknown) => {
      if (value !== proof) throw new Error("The completed Jira branch proof is invalid or stale.");
      return proof;
    }),
  };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    temporaryDirectories.splice(0).map((entry) => rm(entry, { recursive: true, force: true })),
  );
});

async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, value: unknown, status = 200, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
}

async function wireServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((request, response) => void handler(request, response));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function pullRequest(id = 7) {
  return {
    id,
    title: `Fix token ${["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_")}`,
    description: "Existing PR content is data only",
    state: "OPEN",
    author: { display_name: "Ada" },
    source: { branch: { name: "feature/app-6" } },
    destination: { branch: { name: "main" } },
    links: { html: { href: `https://bitbucket.org/acme/widget/pull-requests/${id}` } },
    created_on: "2026-09-06T00:00:00.000Z",
    updated_on: "2026-09-06T01:00:00.000Z",
  };
}

function readonlyClient(origin: string, options = {}): BitbucketReadonlyClient {
  return createBitbucketReadonlyClientForTesting(
    { workspace: "acme", environment, ...options },
    { fetch, apiOrigin: origin },
  );
}

describe("Bitbucket Cloud read-only wire adapter", () => {
  it("reads repositories and a complete PR across real paginated endpoints", async () => {
    const observed: ObservedRequest[] = [];
    let origin = "";
    origin = await wireServer(async (request, response) => {
      observed.push({
        method: request.method ?? "",
        url: request.url ?? "",
        authorizationPresent: request.headers.authorization?.startsWith("Basic ") === true,
        body: await requestBody(request),
      });
      const url = new URL(request.url ?? "/", origin);
      if (url.pathname === "/2.0/repositories/acme" && !url.searchParams.has("page")) {
        json(response, {
          values: [
            {
              uuid: "{repo}",
              slug: "widget",
              name: "Widget",
              full_name: "acme/widget",
              mainbranch: { name: "main" },
              links: { html: { href: "https://bitbucket.org/acme/widget" } },
            },
          ],
          next: `${origin}/2.0/repositories/acme?page=2`,
        });
      } else if (url.pathname === "/2.0/repositories/acme" && url.searchParams.has("page")) {
        json(response, { values: [] });
      } else if (url.pathname.endsWith("/pullrequests")) {
        json(response, { values: [pullRequest()] });
      } else if (url.pathname.endsWith("/pullrequests/7")) {
        json(response, pullRequest());
      } else if (url.pathname.endsWith("/pullrequests/7/commits")) {
        json(response, {
          values: [
            {
              hash: "abcdef1234567890",
              message: "fix",
              author: { raw: "Ada <ada@example.test>" },
              date: "2026-09-06T00:30:00.000Z",
              links: { html: { href: "https://bitbucket.org/acme/widget/commits/abcdef1" } },
            },
          ],
        });
      } else if (url.pathname.endsWith("/pullrequests/7/comments")) {
        json(response, {
          values: [
            {
              id: 3,
              content: { raw: "review note" },
              user: { display_name: "Grace" },
              created_on: "2026-09-06T00:40:00.000Z",
              updated_on: "2026-09-06T00:40:00.000Z",
            },
          ],
        });
      } else if (url.pathname.endsWith("/pullrequests/7/diffstat")) {
        json(response, {
          values: [
            {
              status: "modified",
              lines_added: 2,
              lines_removed: 1,
              old: { path: "src/a.ts" },
              new: { path: "src/a.ts" },
              binary: false,
            },
            {
              status: "added",
              lines_added: 0,
              lines_removed: 0,
              old: null,
              new: { path: "logo.png" },
              binary: true,
            },
          ],
        });
      } else if (url.pathname.endsWith("/commit/abcdef1234567890/statuses")) {
        json(response, {
          values: [
            { key: "ci", state: "SUCCESSFUL", name: "CI", updated_on: "2026-09-06T00:50:00.000Z" },
          ],
        });
      } else if (url.pathname.endsWith("/pullrequests/7/diff")) {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(
          "diff --git a/src/a.ts b/src/a.ts\n+safe\nBinary files a/logo.png and b/logo.png differ",
        );
      } else {
        json(response, { error: "not found" }, 404);
      }
    });
    const client = readonlyClient(origin);

    await expect(client.listRepositories()).resolves.toHaveLength(1);
    const listed = await client.listPullRequests("widget");
    expect(listed[0]?.title).toContain("[REDACTED]");
    const detail = await client.getPullRequestDetail("widget", 7);
    expect(detail).toMatchObject({
      id: 7,
      commits: [{ hash: "abcdef1234567890" }],
      comments: [{ content: "review note" }],
      statuses: [{ key: "ci", state: "SUCCESSFUL" }],
      diffstat: [
        { path: "src/a.ts", isBinary: false },
        { path: "logo.png", isBinary: true },
      ],
    });
    await expect(client.getDiff("widget", 7)).resolves.toMatchObject({
      isBinary: true,
      truncated: false,
    });
    expect(observed.every((entry) => entry.method === "GET" && entry.body === "")).toBe(true);
    expect(observed.every((entry) => entry.authorizationPresent)).toBe(true);
    expect(JSON.stringify(observed)).not.toContain(environment.BITBUCKET_APP_PASSWORD);
  });

  it("fails closed for malformed, unauthorized, forbidden, redirect, cross-origin, and oversized responses", async () => {
    let origin = "";
    origin = await wireServer((request, response) => {
      const url = new URL(request.url ?? "/", origin);
      if (url.searchParams.has("malformed")) return json(response, { values: [{ id: "wrong" }] });
      if (url.searchParams.has("unauthorized")) return json(response, { secret: "hidden" }, 401);
      if (url.searchParams.has("forbidden")) return json(response, { secret: "hidden" }, 403);
      if (url.searchParams.has("redirect")) {
        response.writeHead(302, { location: "https://evil.example/steal" });
        return response.end();
      }
      if (url.pathname.endsWith("/diff")) {
        response.writeHead(200, { "content-type": "text/plain" });
        return response.end("x".repeat(65));
      }
      return json(response, { values: [pullRequest()], next: "https://evil.example/page-2" });
    });
    const malformed = readonlyClient(origin);
    await expect(malformed.listPullRequests("widget?malformed=true")).rejects.toThrow(
      "repository is invalid",
    );
    await expect(fetch(`${origin}/health`)).resolves.toBeDefined();
    const direct = (query: string) =>
      createBitbucketReadonlyClientForTesting(
        { workspace: `acme${query}`, environment },
        { fetch, apiOrigin: origin },
      );
    expect(() => direct("?malformed=true")).toThrow("workspace is invalid");

    const routeFetch =
      (suffix: string): typeof fetch =>
      (input, init) => {
        const url = new URL(String(input));
        url.searchParams.set(suffix, "1");
        return fetch(url, init);
      };
    for (const [flag, error] of [
      ["malformed", HttpPayloadError],
      ["unauthorized", HttpRemoteError],
      ["forbidden", HttpRemoteError],
      ["redirect", HttpRedirectError],
    ] as const) {
      const client = createBitbucketReadonlyClientForTesting(
        { workspace: "acme", environment },
        { fetch: routeFetch(flag), apiOrigin: origin },
      );
      await expect(client.listPullRequests("widget")).rejects.toBeInstanceOf(error);
    }
    const crossOrigin = readonlyClient(origin);
    await expect(crossOrigin.listPullRequests("widget")).rejects.toBeInstanceOf(HttpTransportError);
    const capped = readonlyClient(origin, { maxDiffBytes: 64 });
    await expect(capped.getDiff("widget", 7)).rejects.toBeInstanceOf(HttpResponseTooLargeError);
  });

  it("bounds 429 retry, cancellation, timeout, and page count", async () => {
    let attempts = 0;
    let origin = "";
    origin = await wireServer((request, response) => {
      const url = new URL(request.url ?? "/", origin);
      if (url.pathname.includes("cancel")) return;
      if (url.pathname.includes("rate")) {
        attempts += 1;
        return json(response, {}, 429, { "retry-after": "0" });
      }
      json(response, { values: [pullRequest()], next: `${origin}${url.pathname}?page=again` });
    });
    const client = readonlyClient(origin, { timeoutMs: 250, maxRetries: 1, maxPages: 1 });
    await expect(client.listPullRequests("rate")).rejects.toMatchObject({ status: 429 });
    expect(attempts).toBe(2);
    await expect(client.listPullRequests("cancel")).rejects.toBeInstanceOf(HttpTimeoutError);
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.listPullRequests("widget", "OPEN", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(client.listPullRequests("widget")).rejects.toBeInstanceOf(HttpTransportError);
  });

  it("offers no callable existing-PR mutation and emits zero mutation requests", async () => {
    const methods: string[] = [];
    const origin = await wireServer((request, response) => {
      methods.push(request.method ?? "");
      json(response, { values: [] });
    });
    const client = readonlyClient(origin);
    await client.listPullRequests("widget");
    const dynamicClient: Readonly<Record<string, unknown>> = client;
    for (const method of ["approve", "comment", "decline", "merge", "update", "delete"]) {
      expect(dynamicClient[method]).toBeUndefined();
    }
    expect(methods).toEqual(["GET"]);
  });
});

describe("Bitbucket protected create-PR wire capability", () => {
  it("revalidates a real worktree HEAD and effective origin at dispatch time", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "neogent-bitbucket-wire-"));
    temporaryDirectories.push(workspaceRoot);
    const worktreePath = path.join(workspaceRoot, "app-6");
    await execFileAsync("git", ["init", "-b", "neogent/app-6", worktreePath]);
    await execFileAsync("git", ["config", "user.email", "test@example.test"], {
      cwd: worktreePath,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: worktreePath });
    await writeFile(path.join(worktreePath, "README.md"), "one\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "test"], { cwd: worktreePath });
    await execFileAsync(
      "git",
      ["remote", "add", "origin", "https://bitbucket.org/acme/widget.git"],
      { cwd: worktreePath },
    );
    const git = {
      run: async (_program: "git", args: readonly string[], options: { readonly cwd: string }) => {
        try {
          const result = await execFileAsync("git", [...args], { cwd: options.cwd });
          return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
        } catch (error) {
          const failed = error as Error & { code?: number; stdout?: string; stderr?: string };
          return {
            exitCode: typeof failed.code === "number" ? failed.code : 1,
            stdout: failed.stdout ?? "",
            stderr: failed.stderr ?? "",
          };
        }
      },
    };
    const record = {
      jobId: "job-6",
      issueKey: "APP-6",
      jobState: "awaiting_approval" as const,
      workspace: "acme",
      repository: "widget",
      workspaceRoot,
      worktreePath,
      sourceBranch: "neogent/app-6",
    };
    const verifier = createBranchProofVerifier({ load: async () => record, git });
    const issued = await verifier.issue("job-6");
    await expect(verifier.verify(issued)).resolves.toEqual(issued);

    await execFileAsync(
      "git",
      ["remote", "set-url", "origin", "https://bitbucket.org/acme/other.git"],
      { cwd: worktreePath },
    );
    await expect(verifier.verify(issued)).rejects.toThrow("invalid or stale");
    await execFileAsync("git", ["remote", "set-url", "origin", issued.effectiveRemote], {
      cwd: worktreePath,
    });
    await execFileAsync("git", ["config", "remote.origin.pushurl", issued.effectiveRemote], {
      cwd: worktreePath,
    });
    await expect(verifier.verify(issued)).rejects.toThrow("invalid or stale");
    await execFileAsync("git", ["config", "--unset-all", "remote.origin.pushurl"], {
      cwd: worktreePath,
    });
    await execFileAsync(
      "git",
      ["config", "url.https://evil.invalid/.pushInsteadOf", "https://bitbucket.org/"],
      { cwd: worktreePath },
    );
    await expect(verifier.verify(issued)).rejects.toThrow("invalid or stale");
    await execFileAsync(
      "git",
      ["config", "--unset-all", "url.https://evil.invalid/.pushInsteadOf"],
      { cwd: worktreePath },
    );
    await writeFile(path.join(worktreePath, "README.md"), "two\n");
    await execFileAsync("git", ["commit", "-am", "move head"], { cwd: worktreePath });
    await expect(verifier.verify(issued)).rejects.toThrow("invalid or stale");
  });

  it("creates only a new PR from exact completed-job proof with one zero-retry POST", async () => {
    const observed: ObservedRequest[] = [];
    const origin = await wireServer(async (request, response) => {
      observed.push({
        method: request.method ?? "",
        url: request.url ?? "",
        authorizationPresent: request.headers.authorization?.startsWith("Basic ") === true,
        body: await requestBody(request),
      });
      json(response, pullRequest(9));
    });
    const git = { run: vi.fn() };
    const actions = createBitbucketActionsForTesting(
      { environment, proofVerifier: proofVerifier() },
      { fetch, apiOrigin: origin, git },
    );
    const input = { title: "Fix APP-6", description: "Validated patch", destinationBranch: "main" };
    const binding = createCreatePullRequestBinding("request-create-6", proof, input);
    const authorization = await durablyAuthorize(binding);

    await expect(
      actions.createPullRequest(proof, input, authorization, "request-create-6"),
    ).resolves.toMatchObject({ id: 9, repository: { workspace: "acme", slug: "widget" } });
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ method: "POST", authorizationPresent: true });
    expect(JSON.parse(observed[0]?.body ?? "{}")).toEqual({
      title: "Fix APP-6",
      description: "Validated patch",
      source: { branch: { name: "neogent/app-6" } },
      destination: { branch: { name: "main" } },
      close_source_branch: false,
    });
    expect(observed[0]?.body).not.toContain("pullRequestId");
    expect(JSON.stringify(observed)).not.toContain(environment.BITBUCKET_APP_PASSWORD);
    await expect(
      actions.createPullRequest(proof, input, authorization, "request-create-6"),
    ).rejects.toThrow("authorization");
    expect(observed).toHaveLength(1);
  });

  it("does not request or retry when authorization/proof fails or a write is rate limited", async () => {
    let requests = 0;
    const origin = await wireServer((_request, response) => {
      requests += 1;
      json(response, {}, 429, { "retry-after": "0" });
    });
    const actions = createBitbucketActionsForTesting(
      { environment, proofVerifier: proofVerifier() },
      { fetch, apiOrigin: origin, git: { run: vi.fn() } },
    );
    const input = { title: "Fix APP-6", description: "", destinationBranch: "main" };
    await expect(actions.createPullRequest(proof, input, {}, "request-create-6")).rejects.toThrow(
      "authorization",
    );
    await expect(
      actions.createPullRequest({ ...proof }, input, {}, "request-create-6"),
    ).rejects.toThrow("proof");
    expect(requests).toBe(0);

    const binding = createCreatePullRequestBinding("request-create-6", proof, input);
    await expect(
      actions.createPullRequest(proof, input, await durablyAuthorize(binding), "request-create-6"),
    ).rejects.toMatchObject({ status: 429 });
    expect(requests).toBe(1);
  });
});
