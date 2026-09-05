import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ZodType } from "zod";

const MAX_BODY_BYTES = 64 * 1024;
const DEV_SERVER_PORTS = new Set(["5273"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export const REQUEST_HEADER_NAME = "x-neogent-request";
export const REQUEST_HEADER_VALUE = "neogent-ui";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly publicMessage: string,
  ) {
    super(publicMessage);
    this.name = "HttpError";
  }
}

export function createRequestToken(): string {
  return randomBytes(32).toString("hex");
}

export function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader(
    "content-security-policy",
    "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

export function protectMutation(req: IncomingMessage, expectedToken: string): void {
  const contentType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json.");
  }

  const host = parseHost(req.headers.host);
  const origin = parseOrigin(req.headers.origin);
  const requestHeader = req.headers[REQUEST_HEADER_NAME];
  const serverPort = String(req.socket.localPort ?? "");
  if (
    !host ||
    !origin ||
    !LOOPBACK_HOSTS.has(host.hostname) ||
    !LOOPBACK_HOSTS.has(origin.hostname) ||
    !allowedOriginPort(origin.port, serverPort) ||
    requestHeader !== REQUEST_HEADER_VALUE
  ) {
    throw new HttpError(403, "Request origin is not allowed.");
  }

  const suppliedToken = req.headers["x-neogent-request-token"];
  if (typeof suppliedToken !== "string" || !tokensMatch(suppliedToken, expectedToken)) {
    throw new HttpError(403, "Request token is invalid.");
  }
}

export async function readJson<T>(req: IncomingMessage, schema: ZodType<T>): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const rawChunk of req) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
    chunks.push(chunk);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "Invalid JSON request body.");
  }

  const result = schema.safeParse(parsed);
  if (!result.success) throw new HttpError(400, "Invalid request body.");
  return result.data;
}

function parseHost(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    return new URL(`http://${value}`);
  } catch {
    return undefined;
  }
}

function parseOrigin(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const origin = new URL(value);
    return origin.protocol === "http:" || origin.protocol === "https:" ? origin : undefined;
  } catch {
    return undefined;
  }
}

function allowedOriginPort(originPort: string, serverPort: string): boolean {
  if (originPort === serverPort) {
    return true;
  }
  return DEV_SERVER_PORTS.has(originPort);
}

function tokensMatch(supplied: string, expected: string): boolean {
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return (
    suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes)
  );
}
