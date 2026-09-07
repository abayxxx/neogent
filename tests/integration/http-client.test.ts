import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createPinnedHttpClient,
  HttpPayloadError,
  HttpRedirectError,
  HttpResponseTooLargeError,
  HttpTimeoutError,
  HttpTransportError,
  isProductionAtlassianOrigin,
} from "../../server/integrations/http-client.ts";

const origin = "http://127.0.0.1:49152";
const pageSchema = z
  .object({ values: z.array(z.number()), next: z.string().url().optional() })
  .strict();

function response(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("origin-pinned HTTP transport", () => {
  it("allows only official production origins at label boundaries", () => {
    expect(isProductionAtlassianOrigin("https://acme.atlassian.net")).toBe(true);
    expect(isProductionAtlassianOrigin("https://api.bitbucket.org")).toBe(true);
    expect(isProductionAtlassianOrigin("https://api.atlassian.com")).toBe(true);
    expect(isProductionAtlassianOrigin("https://evil-atlassian.net")).toBe(false);
    expect(isProductionAtlassianOrigin("https://acme.atlassian.net.evil.example")).toBe(false);
    expect(isProductionAtlassianOrigin("https://user@acme.atlassian.net")).toBe(false);
    expect(isProductionAtlassianOrigin("https://acme.atlassian.net:8443")).toBe(false);
    expect(isProductionAtlassianOrigin("not a url")).toBe(false);
  });

  it("follows only same-origin pages, uses selected fields, and bounds page count", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ values: [1], next: `${origin}/two?fields=id` }))
      .mockResolvedValueOnce(response({ values: [2] }));
    const client = createPinnedHttpClient({
      fetch: fetchMock,
      originPolicy: { allowedOrigins: [origin] },
      maxPages: 2,
    });

    await expect(
      client.paginate({
        url: `${origin}/one?fields=id`,
        schema: pageSchema,
        values: (page) => page.values,
        next: (page) => page.next,
      }),
    ).resolves.toEqual([1, 2]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${origin}/one?fields=id`,
      `${origin}/two?fields=id`,
    ]);

    const crossOrigin = createPinnedHttpClient({
      fetch: fetchMock,
      originPolicy: { allowedOrigins: [origin] },
    });
    await expect(
      crossOrigin.paginate({
        url: `${origin}/one`,
        schema: pageSchema,
        values: (page) => page.values,
        next: () => "https://evil.example/next",
      }),
    ).rejects.toBeInstanceOf(HttpTransportError);

    const bounded = createPinnedHttpClient({
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(response({ values: [1], next: `${origin}/again` })),
      originPolicy: { allowedOrigins: [origin] },
      maxPages: 1,
    });
    await expect(
      bounded.paginate({
        url: `${origin}/one`,
        schema: pageSchema,
        values: (page) => page.values,
        next: (page) => page.next,
      }),
    ).rejects.toBeInstanceOf(HttpTransportError);

    await expect(
      client.paginate({
        url: `${origin}/invalid-page-limit`,
        schema: pageSchema,
        values: (page) => page.values,
        next: (page) => page.next,
        maxPages: 0.5,
      }),
    ).rejects.toBeInstanceOf(HttpTransportError);
  });

  it("uses manual redirects, caps streamed bodies, and sanitizes malformed responses", async () => {
    const redirectFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
      );
    const redirectClient = createPinnedHttpClient({
      fetch: redirectFetch,
      originPolicy: { allowedOrigins: [origin] },
    });
    await expect(
      redirectClient.json({ url: `${origin}/redirect`, schema: z.object({}).strict() }),
    ).rejects.toBeInstanceOf(HttpRedirectError);
    expect(redirectFetch.mock.calls[0]?.[1]?.redirect).toBe("manual");

    const large = new Response(new Uint8Array(64), {
      headers: { "content-type": "application/json" },
    });
    const tooLarge = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(large),
      originPolicy: { allowedOrigins: [origin] },
      maxResponseBytes: 8,
    });
    await expect(tooLarge.text({ url: `${origin}/large` })).rejects.toBeInstanceOf(
      HttpResponseTooLargeError,
    );

    const malformed = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("not json")),
      originPolicy: { allowedOrigins: [origin] },
    });
    await expect(
      malformed.json({ url: `${origin}/bad`, schema: z.object({ ok: z.boolean() }).strict() }),
    ).rejects.toBeInstanceOf(HttpPayloadError);

    const empty = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null)),
      originPolicy: { allowedOrigins: [origin] },
    });
    await expect(empty.text({ url: `${origin}/empty` })).resolves.toBe("");

    const production = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("ok")),
    });
    await expect(
      production.text({ url: "https://api.bitbucket.org/2.0/repositories" }),
    ).resolves.toBe("ok");
  });

  it("bounds Retry-After retries and handles cancellation/timeouts without leaking remote errors", async () => {
    const sleep = vi.fn(async () => undefined);
    const retryingFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response({ error: "secret" }, { status: 429, headers: { "retry-after": "1" } }),
      )
      .mockResolvedValueOnce(response({ ok: true }));
    const client = createPinnedHttpClient({
      fetch: retryingFetch,
      sleep,
      originPolicy: { allowedOrigins: [origin] },
      maxRetries: 1,
      maxRetryDelayMs: 100,
    });
    await expect(
      client.json({ url: `${origin}/retry`, schema: z.object({ ok: z.boolean() }).strict() }),
    ).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(100, expect.any(AbortSignal));

    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      client.text({ url: `${origin}/cancel`, signal: cancelled.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const hanging = createPinnedHttpClient({
      fetch: vi
        .fn<typeof fetch>()
        .mockImplementation(
          (_url, options) =>
            new Promise((_resolve, reject) =>
              options?.signal?.addEventListener("abort", () =>
                reject(new DOMException("aborted", "AbortError")),
              ),
            ),
        ),
      originPolicy: { allowedOrigins: [origin] },
      timeoutMs: 1,
    });
    await expect(hanging.text({ url: `${origin}/hang` })).rejects.toBeInstanceOf(HttpTimeoutError);

    const unauthorized = createPinnedHttpClient({
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(response({ message: "credential=/tmp/key" }, { status: 401 })),
      originPolicy: { allowedOrigins: [origin] },
    });
    await expect(unauthorized.text({ url: `${origin}/unauthorized` })).rejects.toMatchObject({
      message: "Remote service rejected the request.",
      status: 401,
    });

    const policyClient = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>(),
      originPolicy: {
        isAllowedOrigin: (candidate) => candidate === "https://example.atlassian.net",
      },
    });
    await expect(
      policyClient.text({ url: "https://api.bitbucket.org/2.0" }),
    ).rejects.toBeInstanceOf(HttpTransportError);

    const boundedRetries = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(response({}, { status: 503 })),
      sleep,
      originPolicy: { allowedOrigins: [origin] },
      maxRetries: 10_000,
      maxRetryDelayMs: 10_000_000,
    });
    await expect(boundedRetries.text({ url: `${origin}/bounded-retries` })).rejects.toMatchObject({
      status: 503,
    });
    expect(sleep.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  it("keeps timeout and caller cancellation active while streaming the response body", async () => {
    const stalledResponse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
          },
        }),
      );
    const timed = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(stalledResponse()),
      originPolicy: { allowedOrigins: [origin] },
      timeoutMs: 10,
    });
    await expect(timed.text({ url: `${origin}/stalled-body` })).rejects.toBeInstanceOf(
      HttpTimeoutError,
    );

    const cancellation = new AbortController();
    const cancelled = createPinnedHttpClient({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(stalledResponse()),
      originPolicy: { allowedOrigins: [origin] },
      timeoutMs: 2_000,
    });
    const pending = cancelled.text({ url: `${origin}/cancel-body`, signal: cancellation.signal });
    queueMicrotask(() => cancellation.abort());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("cancels retryable response bodies before issuing another request", async () => {
    const cancel = vi.fn();
    const retryBody = new ReadableStream<Uint8Array>({ cancel });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(retryBody, { status: 503 }))
      .mockResolvedValueOnce(new Response("ok"));
    const client = createPinnedHttpClient({
      fetch: fetchMock,
      sleep: async () => undefined,
      originPolicy: { allowedOrigins: [origin] },
      maxRetries: 1,
    });

    await expect(client.text({ url: `${origin}/retry-body` })).resolves.toBe("ok");
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("cancels a body rejected by its declared content length", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const client = createPinnedHttpClient({
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(body, { headers: { "content-length": "1000" } })),
      originPolicy: { allowedOrigins: [origin] },
      maxResponseBytes: 8,
    });

    await expect(client.text({ url: `${origin}/declared-large` })).rejects.toBeInstanceOf(
      HttpResponseTooLargeError,
    );
    expect(cancel).toHaveBeenCalledOnce();
  });
});
