import { createServer, type Server } from "node:http";
import {
  createRequestToken,
  HttpError,
  protectMutation,
  setSecurityHeaders,
} from "../http-security.ts";
import { EventBuffer } from "../orchestration/events.ts";
import { type OrchestrationApi, routeOrchestrationRequest } from "../orchestration/router.ts";

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

function validateHost(host: string | undefined): void {
  if (!host) throw new HttpError(400, "Invalid Host header.");
  try {
    if (!loopback.has(new URL(`http://${host}`).hostname)) {
      throw new HttpError(403, "Request host is not allowed.");
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid Host header.");
  }
}

function errorResponse(error: unknown): { readonly status: number; readonly message: string } {
  if (error instanceof HttpError) return { status: error.status, message: error.publicMessage };
  return { status: 500, message: "Internal server error." };
}

export interface OrchestrationServer {
  readonly server: Server;
  readonly requestToken: string;
  readonly events: EventBuffer;
}

export function createOrchestrationApiServer(
  api: OrchestrationApi,
  options: { readonly requestToken?: string; readonly events?: EventBuffer } = {},
): OrchestrationServer {
  const requestToken = options.requestToken ?? createRequestToken();
  const events = options.events ?? new EventBuffer();
  const server = createServer(async (req, res) => {
    setSecurityHeaders(res);
    try {
      validateHost(req.headers.host);
      if (req.method === "POST") protectMutation(req, requestToken);
      if (!(await routeOrchestrationRequest(req, res, api, events))) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Not found." }));
      }
    } catch (error) {
      if (res.headersSent) return res.end();
      const safe = errorResponse(error);
      res.writeHead(safe.status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: safe.message }));
    }
  });
  return { server, requestToken, events };
}
