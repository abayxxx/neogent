import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { HttpTimeoutError } from "../../server/integrations/http-client.ts";
import {
  createJiraClient,
  JiraAuthenticationError,
  JiraPermissionError,
  JiraRateLimitError,
  jiraCommentBinding,
  jiraTransitionBinding,
  resolveJiraApiTokenCredential,
} from "../../server/integrations/jira.ts";
import { durablyAuthorize } from "../support/protected-authorization.ts";

type WireRequest = { readonly url: string; readonly method: string; readonly body: string };
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function wireServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<{ readonly origin: string; readonly requests: WireRequest[] }> {
  const requests: WireRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ url: request.url ?? "", method: request.method ?? "", body });
      handler(request, response, body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("wire server did not bind");
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { origin: `http://127.0.0.1:${address.port}`, requests };
}

function issue(key: string, updated: string) {
  return {
    id: key === "APP-1" ? "1" : "2",
    key,
    fields: {
      summary: `Summary ${key}`,
      description: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "data" }] }],
      },
      issuetype: { name: "Bug" },
      status: { name: "Open" },
      project: { key: "APP" },
      components: [],
      labels: [],
      assignee: null,
      updated,
    },
  };
}

function client(origin: string, extra: Record<string, unknown> = {}) {
  return createJiraClient({
    baseUrl: origin,
    credentials: resolveJiraApiTokenCredential({
      JIRA_EMAIL: "developer@example.test",
      JIRA_API_TOKEN: "jira-token-placeholder",
    }),
    transport: {
      originPolicy: { allowedOrigins: [origin] },
      maxRetryDelayMs: 1,
      ...extra,
    },
  });
}

function authorization(
  binding: ReturnType<typeof jiraCommentBinding> | ReturnType<typeof jiraTransitionBinding>,
) {
  return durablyAuthorize(binding);
}

describe("Jira wire integration", () => {
  it("POSTs enhanced search through two pages and fetches normalized issue details", async () => {
    const wire = await wireServer((_request, response, rawBody) => {
      const body = JSON.parse(rawBody || "{}");
      response.setHeader("content-type", "application/json");
      if (body.nextPageToken === "next-2") {
        response.end(
          JSON.stringify({
            issues: [
              { ...issue("APP-1", "2026-09-07T00:00:00.000Z"), id: "3" },
              issue("APP-2", "2026-09-05T00:00:00.000Z"),
            ],
          }),
        );
        return;
      }
      if (_request.method === "GET") {
        response.end(JSON.stringify(issue("APP-3", "2026-09-04T00:00:00.000Z")));
        return;
      }
      response.end(
        JSON.stringify({
          issues: [issue("APP-1", "2026-09-06T00:00:00.000Z")],
          nextPageToken: "next-2",
        }),
      );
    });
    const jira = client(wire.origin);
    const searched = await jira.read.searchIssues({
      jql: "project = APP AND assignee = currentUser() AND status = Open ORDER BY updated DESC",
    });
    expect(searched).toHaveLength(2);
    expect(searched[0]).toMatchObject({ key: "APP-1", id: "3" });
    await expect(jira.read.getIssue("APP-3")).resolves.toMatchObject({ key: "APP-3" });
    expect(wire.requests.map((request) => [request.method, request.url])).toEqual([
      ["POST", "/rest/api/3/search/jql"],
      ["POST", "/rest/api/3/search/jql"],
      ["GET", expect.stringMatching(/^\/rest\/api\/3\/issue\/APP-3\?fields=/)],
    ]);
    const firstSearchBody = JSON.parse(wire.requests[0]?.body ?? "{}");
    expect(firstSearchBody).toMatchObject({
      jql: "project = APP AND assignee = currentUser() AND status = Open ORDER BY updated DESC",
      maxResults: 50,
    });
    expect(firstSearchBody.fields).toEqual([
      "summary",
      "description",
      "issuetype",
      "status",
      "project",
      "components",
      "labels",
      "assignee",
      "updated",
    ]);
  });

  it.each([
    [401, JiraAuthenticationError],
    [403, JiraPermissionError],
  ] as const)("maps %s without exposing the response body", async (status, ErrorClass) => {
    const wire = await wireServer((_request, response) => {
      response.statusCode = status;
      response.end("credential=/private/secret");
    });
    await expect(client(wire.origin).read.searchIssues()).rejects.toBeInstanceOf(ErrorClass);
    await expect(client(wire.origin).read.searchIssues()).rejects.not.toMatchObject({
      message: expect.stringContaining("private"),
    });
  });

  it("rejects malformed wire payloads without returning partial data", async () => {
    const wire = await wireServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ issues: [issue("APP-1", "not-a-time")] }));
    });
    await expect(client(wire.origin).read.searchIssues()).rejects.toMatchObject({
      name: "JiraPayloadError",
      message: "Jira returned malformed data.",
    });
  });

  it("bounds 429 retries for reads", async () => {
    let reads = 0;
    const wire = await wireServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.includes("/comment")) {
        response.statusCode = 429;
        response.end(JSON.stringify({ error: "slow down" }));
        return;
      }
      reads += 1;
      response.statusCode = 429;
      response.setHeader("retry-after", "0");
      response.end(JSON.stringify({ error: "slow down" }));
    });
    await expect(client(wire.origin, { maxRetries: 2 }).read.searchIssues()).rejects.toBeInstanceOf(
      JiraRateLimitError,
    );
    expect(reads).toBe(3);
  });

  it("sends protected writes only with exact authorization and never retries them", async () => {
    let commentAttempts = 0;
    const wire = await wireServer((request, response) => {
      if (request.url?.endsWith("/comment")) {
        commentAttempts += 1;
        response.statusCode = 429;
        response.end(JSON.stringify({ error: "slow down" }));
        return;
      }
      response.statusCode = 204;
      response.end();
    });
    const jira = client(wire.origin, { maxRetries: 5 });
    const comment = {
      jobId: "job-1",
      requestId: "comment-1",
      worktreeHead: "abc123",
      issueKey: "APP-1",
      body: "Ready",
    } as const;
    const commentBinding = jiraCommentBinding(comment);
    await expect(
      jira.comments.addComment(comment, await authorization(commentBinding)),
    ).rejects.toBeInstanceOf(JiraRateLimitError);
    expect(commentAttempts).toBe(1);

    const transition = {
      jobId: "job-1",
      requestId: "transition-1",
      worktreeHead: "abc123",
      issueKey: "APP-1",
      transitionId: "31",
    } as const;
    await expect(
      jira.transitions.transitionIssue(
        transition,
        await authorization(jiraTransitionBinding(transition)),
      ),
    ).resolves.toEqual({ transitioned: true });
    expect(wire.requests.at(-1)).toMatchObject({
      method: "POST",
      url: "/rest/api/3/issue/APP-1/transitions",
      body: JSON.stringify({ transition: { id: "31" } }),
    });

    await expect(
      jira.transitions.transitionIssue(
        { ...transition, transitionId: "41" },
        await authorization(jiraTransitionBinding(transition)),
      ),
    ).rejects.toMatchObject({ name: "JiraAuthorizationError" });
    expect(wire.requests).toHaveLength(2);
  });

  it("propagates caller cancellation and typed timeouts", async () => {
    const wire = await wireServer(() => undefined);
    const cancelled = new AbortController();
    const pending = client(wire.origin).read.searchIssues({ signal: cancelled.signal });
    cancelled.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(client(wire.origin, { timeoutMs: 5 }).read.searchIssues()).rejects.toBeInstanceOf(
      HttpTimeoutError,
    );
  });
});
