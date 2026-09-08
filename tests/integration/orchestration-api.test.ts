import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrchestrationApiServer } from "../../server/http/orchestration-server.ts";
import type { OrchestrationApi } from "../../server/orchestration/router.ts";

const servers: ReturnType<typeof createOrchestrationApiServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(({ server }) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

function fakeApi(): OrchestrationApi {
  return {
    connections: vi.fn(async () => ({ jira: { configured: true, authenticated: true } })),
    refreshInbox: vi.fn(async () => [{ key: "APP-1" }]),
    executeIssue: vi.fn(async ({ issueKey }) => ({ id: "job-1", issueKey, state: "queued" })),
    getJob: vi.fn(async (jobId) => ({ id: jobId, state: "awaiting_approval" })),
    cancelJob: vi.fn(async (jobId) => ({ id: jobId, state: "cancelled" })),
    decideApproval: vi.fn(async (approvalId, decision) => ({
      approval: { id: approvalId, decision },
    })),
    executeAction: vi.fn(async (jobId, input) => ({ job: { id: jobId }, action: input.action })),
    listPullRequests: vi.fn(async () => [{ id: 3, title: "Read-only PR" }]),
    getPullRequest: vi.fn(async (repository, id) => ({ repository, id })),
    createDigest: vi.fn(async () => ({ preview: "visible", modelInput: "visible" })),
    createSummary: vi.fn(async () => ({ markdown: "## Purpose\nSafe" })),
    audit: vi.fn(async () => ({ events: [], nextCursor: null })),
  };
}

async function running(api: OrchestrationApi = fakeApi()) {
  const created = createOrchestrationApiServer(api, { requestToken: "t".repeat(64) });
  servers.push(created);
  await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
  const port = (created.server.address() as AddressInfo).port;
  return { ...created, origin: `http://127.0.0.1:${port}` };
}

function mutationHeaders(origin: string, token = "t".repeat(64)): HeadersInit {
  return {
    "content-type": "application/json",
    origin,
    "x-neogent-request": "neogent-ui",
    "x-neogent-request-token": token,
  };
}

describe("orchestration HTTP API", () => {
  it("serves redacted read routes and strict protected mutation routes", async () => {
    const app = await running();
    expect(await (await fetch(`${app.origin}/api/connections/status`)).json()).toMatchObject({
      connections: { jira: { configured: true } },
    });

    const denied = await fetch(`${app.origin}/api/jobs/execute`, {
      method: "POST",
      headers: mutationHeaders(app.origin, "x".repeat(64)),
      body: JSON.stringify({ issueKey: "APP-1" }),
    });
    expect(denied.status).toBe(403);

    const malformed = await fetch(`${app.origin}/api/jobs/execute`, {
      method: "POST",
      headers: mutationHeaders(app.origin),
      body: JSON.stringify({ issueKey: "APP-1", [["to", "ken"].join("")]: "must-not-pass" }),
    });
    expect(malformed.status).toBe(400);

    const started = await fetch(`${app.origin}/api/jobs/execute`, {
      method: "POST",
      headers: mutationHeaders(app.origin),
      body: JSON.stringify({ issueKey: "APP-1", requestId: "request-1" }),
    });
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ job: { issueKey: "APP-1", state: "queued" } });

    expect(await (await fetch(`${app.origin}/api/jobs/job-1`)).json()).toMatchObject({
      job: { id: "job-1", state: "awaiting_approval" },
    });
    expect(await (await fetch(`${app.origin}/api/pull-requests/repo/3`)).json()).toEqual({
      pullRequest: { repository: "repo", id: 3 },
    });
  });

  it("routes every orchestration operation through one protected boundary", async () => {
    const app = await running();
    const post = (pathname: string, body: unknown) =>
      fetch(`${app.origin}${pathname}`, {
        method: "POST",
        headers: mutationHeaders(app.origin),
        body: JSON.stringify(body),
      });

    expect((await post("/api/jira/inbox/refresh", {})).status).toBe(200);
    expect((await post("/api/jobs/job-1/cancel", {})).status).toBe(200);
    expect((await post("/api/approvals/approval-1/decision", { decision: "approve" })).status).toBe(
      200,
    );
    expect(
      (
        await post("/api/jobs/job-1/actions", {
          approvalId: "approval-1",
          action: "commit",
          target: "neogent/app-1",
          payload: { message: "APP-1: fix" },
          worktreeHead: "0123456789abcdef",
        })
      ).status,
    ).toBe(200);
    expect((await fetch(`${app.origin}/api/pull-requests?repository=repo&state=OPEN`)).status).toBe(
      200,
    );
    expect(
      (await post("/api/pull-requests/digest", { repository: "repo", pullRequestId: 3 })).status,
    ).toBe(200);
    expect(
      (await post("/api/pull-requests/summary", { repository: "repo", pullRequestId: 3 })).status,
    ).toBe(200);
    expect((await fetch(`${app.origin}/api/audit?limit=10`)).status).toBe(200);
    expect((await fetch(`${app.origin}/api/audit?limit=9999`)).status).toBe(400);
    expect((await fetch(`${app.origin}/api/pull-requests?state=INVALID`)).status).toBe(400);
    expect((await fetch(`${app.origin}/api/not-found`)).status).toBe(404);
  });

  it("streams typed events and cleans up on disconnect", async () => {
    const app = await running();
    const published = app.events.publish("job_updated", { id: "job-1", state: "running" });
    const controller = new AbortController();
    const response = await fetch(`${app.origin}/api/events`, { signal: controller.signal });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing SSE body.");
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain(`id: ${published.id}`);
    expect(frame).toContain('"type":"job_updated"');
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });

  it("keeps existing pull requests read-only and rejects unsafe route identifiers", async () => {
    const app = await running();
    const mutation = await fetch(`${app.origin}/api/pull-requests/repo/3/merge`, {
      method: "POST",
      headers: mutationHeaders(app.origin),
      body: "{}",
    });
    expect(mutation.status).toBe(404);
    const unsafe = await fetch(`${app.origin}/api/jobs/%2Fetc%2Fpasswd`);
    expect(unsafe.status).toBe(400);
    const reboundStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${app.origin}/api/connections/status`, {
        headers: { host: "evil.example" },
      });
      request.once("response", (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.once("error", reject);
      request.end();
    });
    expect(reboundStatus).toBe(403);
    const malformedHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${app.origin}/api/connections/status`, {
        headers: { host: "[" },
      });
      request.once("response", (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.once("error", reject);
      request.end();
    });
    expect(malformedHostStatus).toBe(400);

    const failing = fakeApi();
    failing.connections = async () => {
      throw new Error("sensitive upstream detail");
    };
    const failedApp = await running(failing);
    const failed = await fetch(`${failedApp.origin}/api/connections/status`);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Internal server error." });
  });
});
