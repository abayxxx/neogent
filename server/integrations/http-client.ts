import type { ZodType } from "zod";

export interface OriginPolicy {
  /** Test-only origins must be explicitly injected; production uses the default policy. */
  readonly allowedOrigins?: readonly string[];
  readonly isAllowedOrigin?: (origin: string) => boolean;
}

export interface PinnedHttpClientOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly originPolicy?: OriginPolicy;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxPages?: number;
  readonly maxRetries?: number;
  readonly maxRetryDelayMs?: number;
}

export interface HttpRequest {
  readonly url: string | URL;
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface JsonHttpRequest<T> extends HttpRequest {
  readonly schema: ZodType<T>;
}

export interface PaginationRequest<TPage, TValue> extends JsonHttpRequest<TPage> {
  readonly values: (page: TPage) => readonly TValue[];
  readonly next: (page: TPage) => string | undefined;
  readonly maxPages?: number;
}

export interface PinnedHttpClient {
  readonly text: (request: HttpRequest) => Promise<string>;
  readonly json: <T>(request: JsonHttpRequest<T>) => Promise<T>;
  readonly paginate: <TPage, TValue>(
    request: PaginationRequest<TPage, TValue>,
  ) => Promise<TValue[]>;
}

export class HttpTransportError extends Error {
  constructor(message = "Remote transport failed.") {
    super(message);
    this.name = "HttpTransportError";
  }
}

export class HttpTimeoutError extends HttpTransportError {
  constructor() {
    super("Remote request timed out.");
    this.name = "HttpTimeoutError";
  }
}

export class HttpRedirectError extends HttpTransportError {
  constructor() {
    super("Remote redirects are not permitted.");
    this.name = "HttpRedirectError";
  }
}

export class HttpResponseTooLargeError extends HttpTransportError {
  constructor() {
    super("Remote response exceeded the configured size limit.");
    this.name = "HttpResponseTooLargeError";
  }
}

export class HttpPayloadError extends HttpTransportError {
  constructor() {
    super("Remote service returned malformed data.");
    this.name = "HttpPayloadError";
  }
}

export class HttpRemoteError extends HttpTransportError {
  constructor(readonly status: number) {
    super("Remote service rejected the request.");
    this.name = "HttpRemoteError";
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_024 * 1_024;
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;
const HARD_MAX_TIMEOUT_MS = 60_000;
const HARD_MAX_RESPONSE_BYTES = 10 * 1_024 * 1_024;
const HARD_MAX_PAGES = 100;
const HARD_MAX_RETRIES = 5;
const HARD_MAX_RETRY_DELAY_MS = 30_000;

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value)) return fallback;
  return Math.min(Math.max(value, minimum), maximum);
}

/** The production allow-list is deliberately not configurable from persisted config. */
export function isProductionAtlassianOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const hostname = url.hostname.toLowerCase();
  return (
    hostname === "api.bitbucket.org" ||
    hostname === "api.atlassian.com" ||
    (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/i.test(hostname) &&
      hostname.endsWith(".atlassian.net"))
  );
}

function isAllowedOrigin(url: URL, policy: OriginPolicy | undefined): boolean {
  if (url.username || url.password || url.protocol !== "https:") {
    // An explicitly injected HTTP test origin is the only exception.
    return policy?.allowedOrigins?.includes(url.origin) === true;
  }
  if (policy?.allowedOrigins !== undefined) return policy.allowedOrigins.includes(url.origin);
  if (policy?.isAllowedOrigin !== undefined) return policy.isAllowedOrigin(url.origin);
  return isProductionAtlassianOrigin(url.origin);
}

function urlFor(value: string | URL, policy: OriginPolicy | undefined): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpTransportError("Remote endpoint is not permitted.");
  }
  if (!isAllowedOrigin(url, policy))
    throw new HttpTransportError("Remote endpoint is not permitted.");
  return url;
}

function abortError(): DOMException {
  return new DOMException("The request was cancelled.", "AbortError");
}

function retryDelay(response: Response, now: () => number, maximum: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (!retryAfter) return Math.min(250, maximum);
  const numeric = Number(retryAfter);
  if (Number.isFinite(numeric) && numeric >= 0)
    return Math.min(Math.ceil(numeric * 1_000), maximum);
  const date = Date.parse(retryAfter);
  return Number.isNaN(date) ? Math.min(250, maximum) : Math.min(Math.max(0, date - now()), maximum);
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Cancellation is best-effort; the request controller remains authoritative.
  }
}

async function readCapped(
  response: Response,
  maximum: number,
  signal: AbortSignal,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximum) {
    await cancelResponseBody(response);
    throw new HttpResponseTooLargeError();
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const cancelRead = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancelRead, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (signal.aborted) throw abortError();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximum) {
        await reader.cancel();
        throw new HttpResponseTooLargeError();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HttpResponseTooLargeError) throw error;
    if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      throw abortError();
    }
    throw new HttpTransportError();
  } finally {
    signal.removeEventListener("abort", cancelRead);
    reader.releaseLock();
  }
  const combined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export function createPinnedHttpClient(options: PinnedHttpClientOptions = {}): PinnedHttpClient {
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  const sleep =
    options.sleep ??
    ((milliseconds, signal) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, milliseconds);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(abortError());
          },
          { once: true },
        );
      }));
  const now = options.now ?? Date.now;
  const timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, HARD_MAX_TIMEOUT_MS);
  const maxResponseBytes = boundedInteger(
    options.maxResponseBytes,
    DEFAULT_MAX_RESPONSE_BYTES,
    1,
    HARD_MAX_RESPONSE_BYTES,
  );
  const maxPages = boundedInteger(options.maxPages, DEFAULT_MAX_PAGES, 1, HARD_MAX_PAGES);
  const maxRetries = boundedInteger(options.maxRetries, DEFAULT_MAX_RETRIES, 0, HARD_MAX_RETRIES);
  const maxRetryDelayMs = boundedInteger(
    options.maxRetryDelayMs,
    DEFAULT_MAX_RETRY_DELAY_MS,
    0,
    HARD_MAX_RETRY_DELAY_MS,
  );

  interface ResponseContext {
    readonly response: Response;
    readonly url: URL;
    readonly signal: AbortSignal;
    readonly timedOut: () => boolean;
    readonly cleanup: () => void;
  }

  async function responseFor(request: HttpRequest): Promise<ResponseContext> {
    const url = urlFor(request.url, options.originPolicy);
    if (request.signal?.aborted) throw abortError();
    const perRequestTimeout = boundedInteger(request.timeoutMs, timeoutMs, 1, HARD_MAX_TIMEOUT_MS);
    const controller = new AbortController();
    let timedOut = false;
    const forwardAbort = () => controller.abort();
    request.signal?.addEventListener("abort", forwardAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, perRequestTimeout);
    const cleanup = () => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", forwardAbort);
    };

    try {
      for (let attempt = 0; ; attempt += 1) {
        if (controller.signal.aborted) {
          if (timedOut) throw new HttpTimeoutError();
          throw abortError();
        }
        let response: Response;
        try {
          response = await fetchImplementation(url, {
            method: request.method ?? "GET",
            headers: request.headers,
            body: request.body,
            signal: controller.signal,
            redirect: "manual",
          });
        } catch {
          if (timedOut) throw new HttpTimeoutError();
          if (request.signal?.aborted) throw abortError();
          throw new HttpTransportError();
        }
        if (controller.signal.aborted) {
          await cancelResponseBody(response);
          if (timedOut) throw new HttpTimeoutError();
          throw abortError();
        }
        if (response.status >= 300 && response.status < 400) {
          await cancelResponseBody(response);
          throw new HttpRedirectError();
        }
        const retryable =
          response.status === 429 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504;
        if (retryable && attempt < maxRetries) {
          await cancelResponseBody(response);
          try {
            await sleep(retryDelay(response, now, maxRetryDelayMs), controller.signal);
          } catch {
            if (timedOut) throw new HttpTimeoutError();
            if (request.signal?.aborted) throw abortError();
            throw new HttpTransportError();
          }
          continue;
        }
        if (!response.ok) {
          await cancelResponseBody(response);
          throw new HttpRemoteError(response.status);
        }
        return {
          response,
          url,
          signal: controller.signal,
          timedOut: () => timedOut,
          cleanup,
        };
      }
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  async function text(request: HttpRequest): Promise<string> {
    const context = await responseFor(request);
    try {
      return await readCapped(
        context.response,
        boundedInteger(request.maxResponseBytes, maxResponseBytes, 1, HARD_MAX_RESPONSE_BYTES),
        context.signal,
      );
    } catch (error) {
      if (context.timedOut()) throw new HttpTimeoutError();
      throw error;
    } finally {
      context.cleanup();
    }
  }

  async function json<T>(request: JsonHttpRequest<T>): Promise<T> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await text(request));
    } catch (error) {
      if (error instanceof HttpTransportError) throw error;
      throw new HttpPayloadError();
    }
    const validated = request.schema.safeParse(parsed);
    if (!validated.success) throw new HttpPayloadError();
    return validated.data;
  }

  async function paginate<TPage, TValue>(
    request: PaginationRequest<TPage, TValue>,
  ): Promise<TValue[]> {
    if (
      request.maxPages !== undefined &&
      (!Number.isInteger(request.maxPages) || request.maxPages < 1)
    ) {
      throw new HttpTransportError("Invalid pagination limit.");
    }
    const pageLimit = boundedInteger(request.maxPages, maxPages, 1, HARD_MAX_PAGES);
    const values: TValue[] = [];
    let current = urlFor(request.url, options.originPolicy);
    const expectedOrigin = current.origin;
    for (let pageNumber = 0; pageNumber < pageLimit; pageNumber += 1) {
      const page = await json({ ...request, url: current });
      values.push(...request.values(page));
      const next = request.next(page);
      if (!next) return values;
      let nextUrl: URL;
      try {
        nextUrl = new URL(next, current);
      } catch {
        throw new HttpTransportError("Remote pagination link is not permitted.");
      }
      if (nextUrl.origin !== expectedOrigin || !isAllowedOrigin(nextUrl, options.originPolicy)) {
        throw new HttpTransportError("Remote pagination link is not permitted.");
      }
      current = nextUrl;
    }
    throw new HttpTransportError("Remote pagination exceeded the configured page limit.");
  }

  return Object.freeze({ text, json, paginate });
}
