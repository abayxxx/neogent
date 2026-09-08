import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { HttpError, readJson } from "../http-security.ts";
import {
  approvalDecisionRequestSchema,
  emptyRequestSchema,
  executeIssueRequestSchema,
  protectedActionRequestSchema,
  pullRequestRequestSchema,
} from "../request-schemas.ts";
import type { EventBuffer } from "./events.ts";

const safeId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._:-]+$/);
const prState = z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]);

export interface OrchestrationApi {
  connections(): Promise<unknown>;
  refreshInbox(): Promise<unknown>;
  executeIssue(input: { readonly issueKey: string; readonly requestId?: string }): Promise<unknown>;
  getJob(jobId: string): Promise<unknown>;
  cancelJob(jobId: string): Promise<unknown>;
  decideApproval(approvalId: string, decision: "approve" | "reject"): Promise<unknown>;
  executeAction(
    jobId: string,
    input: z.infer<typeof protectedActionRequestSchema>,
  ): Promise<unknown>;
  listPullRequests(repository?: string, state?: z.infer<typeof prState>): Promise<unknown>;
  getPullRequest(repository: string, id: number): Promise<unknown>;
  createDigest(input: z.infer<typeof pullRequestRequestSchema>): Promise<unknown>;
  createSummary(input: z.infer<typeof pullRequestRequestSchema>): Promise<unknown>;
  audit(after?: string, limit?: number): Promise<unknown>;
}

function sendJson(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function segment(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "Invalid route identifier.");
  }
  const parsed = safeId.safeParse(decoded);
  if (!parsed.success) throw new HttpError(400, "Invalid route identifier.");
  return parsed.data;
}

function queryUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? "/", "http://localhost");
  } catch {
    throw new HttpError(400, "Invalid request URL.");
  }
}

function sendSse(
  res: ServerResponse,
  event: { readonly id: string; readonly type: string; readonly data: unknown },
): void {
  res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export async function routeOrchestrationRequest(
  req: IncomingMessage,
  res: ServerResponse,
  api: OrchestrationApi,
  events: EventBuffer,
): Promise<boolean> {
  const url = queryUrl(req);
  const { pathname } = url;
  const method = req.method ?? "GET";

  if (method === "GET" && pathname === "/api/connections/status") {
    sendJson(res, { connections: await api.connections() });
    return true;
  }
  if (method === "POST" && pathname === "/api/jira/inbox/refresh") {
    await readJson(req, emptyRequestSchema);
    const issues = await api.refreshInbox();
    events.publish("inbox_refreshed", issues);
    sendJson(res, { issues });
    return true;
  }
  if (method === "POST" && pathname === "/api/jobs/execute") {
    const input = await readJson(req, executeIssueRequestSchema);
    const job = await api.executeIssue(input);
    events.publish("job_updated", job);
    sendJson(res, { job }, 202);
    return true;
  }
  const jobMatch = /^\/api\/jobs\/([^/]+)$/u.exec(pathname);
  if (method === "GET" && jobMatch?.[1]) {
    sendJson(res, { job: await api.getJob(segment(jobMatch[1])) });
    return true;
  }
  const cancelMatch = /^\/api\/jobs\/([^/]+)\/cancel$/u.exec(pathname);
  if (method === "POST" && cancelMatch?.[1]) {
    await readJson(req, emptyRequestSchema);
    const job = await api.cancelJob(segment(cancelMatch[1]));
    events.publish("job_updated", job);
    sendJson(res, { job });
    return true;
  }
  const approvalMatch = /^\/api\/approvals\/([^/]+)\/decision$/u.exec(pathname);
  if (method === "POST" && approvalMatch?.[1]) {
    const input = await readJson(req, approvalDecisionRequestSchema);
    const result = await api.decideApproval(segment(approvalMatch[1]), input.decision);
    events.publish("approval_updated", result);
    sendJson(res, result);
    return true;
  }
  const actionMatch = /^\/api\/jobs\/([^/]+)\/actions$/u.exec(pathname);
  if (method === "POST" && actionMatch?.[1]) {
    const input = await readJson(req, protectedActionRequestSchema);
    const result = await api.executeAction(segment(actionMatch[1]), input);
    events.publish("action_updated", result);
    sendJson(res, result);
    return true;
  }
  if (method === "GET" && pathname === "/api/pull-requests") {
    const repository = url.searchParams.get("repository") ?? undefined;
    const rawState = url.searchParams.get("state") ?? undefined;
    const parsedState = rawState === undefined ? undefined : prState.safeParse(rawState);
    if (parsedState !== undefined && !parsedState.success) {
      throw new HttpError(400, "Invalid pull request state.");
    }
    const state = parsedState?.data;
    sendJson(res, { pullRequests: await api.listPullRequests(repository, state) });
    return true;
  }
  const pullRequestMatch = /^\/api\/pull-requests\/([^/]+)\/([1-9][0-9]*)$/u.exec(pathname);
  if (method === "GET" && pullRequestMatch?.[1] && pullRequestMatch[2]) {
    sendJson(res, {
      pullRequest: await api.getPullRequest(
        segment(pullRequestMatch[1]),
        Number(pullRequestMatch[2]),
      ),
    });
    return true;
  }
  if (method === "POST" && pathname === "/api/pull-requests/digest") {
    const digest = await api.createDigest(await readJson(req, pullRequestRequestSchema));
    events.publish("summary_progress", { state: "preview_ready" });
    sendJson(res, { digest });
    return true;
  }
  if (method === "POST" && pathname === "/api/pull-requests/summary") {
    const summary = await api.createSummary(await readJson(req, pullRequestRequestSchema));
    events.publish("summary_progress", { state: "complete" });
    sendJson(res, { summary });
    return true;
  }
  if (method === "GET" && pathname === "/api/audit") {
    const after = url.searchParams.get("after") ?? undefined;
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw === null ? 100 : Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new HttpError(400, "Invalid audit limit.");
    }
    sendJson(res, await api.audit(after, limit));
    return true;
  }
  if (method === "GET" && pathname === "/api/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    const cursor = url.searchParams.get("cursor") ?? undefined;
    for (const event of events.after(cursor)) sendSse(res, event);
    const unsubscribe = events.subscribe((event) => sendSse(res, event));
    req.once("close", unsubscribe);
    return true;
  }
  return false;
}
