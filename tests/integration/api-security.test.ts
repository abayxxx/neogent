import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer, request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let server: Server;
let providerServer: Server;
let stateRoot = "";
let configPath = "";
let baseUrl = "";
let providerBaseUrl = "";
let requestToken = "";
let providerRequests: readonly string[] = [];
let providerStatus = 200;

beforeAll(async () => {
  stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-security-"));
  configPath = path.join(stateRoot, "neogent.config.json");
  await writeFile(configPath, JSON.stringify({ roots: [], emails: [] }));
  process.env.NEOGENT_CONFIG_PATH = configPath;
  process.env.NEOGENT_NO_LISTEN = "1";
  process.env.NEOGENT_SKIP_ENV_FILE = "1";

  providerServer = createServer((request, response) => {
    providerRequests = [...providerRequests, request.url ?? ""];
    response.writeHead(providerStatus, { "content-type": "application/json" });
    response.end(
      providerStatus === 200
        ? JSON.stringify({ data: [{ id: "wire-model" }] })
        : JSON.stringify({ error: "/Users/private/credential.txt" }),
    );
  });
  await new Promise<void>((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
  const providerAddress = providerServer.address();
  if (!providerAddress || typeof providerAddress === "string") {
    throw new Error("Expected provider TCP server address");
  }
  providerBaseUrl = `http://127.0.0.1:${providerAddress.port}/v1`;

  ({ server } = await import("../../server/index.ts"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  baseUrl = `http://127.0.0.1:${address.port}`;

  const response = await fetch(`${baseUrl}/api/state`);
  const state = (await response.json()) as { requestToken?: string };
  requestToken = state.requestToken ?? "";
});

afterAll(async () => {
  await Promise.all(
    [server, providerServer].map(
      (runningServer) =>
        new Promise<void>((resolve, reject) =>
          runningServer.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
  await rm(stateRoot, { recursive: true, force: true });
});

async function securePost(pathname: string, body: string, headers: Record<string, string> = {}) {
  return sendRequest(pathname, body, {
    "content-type": "application/json",
    origin: baseUrl,
    "x-neogent-request": "neogent-ui",
    "x-neogent-request-token": requestToken,
    ...headers,
  });
}

describe("live localhost API security boundary", () => {
  it("returns a request token and defensive headers when state is requested", async () => {
    // Given the live application server
    // When state is requested
    const response = await fetch(`${baseUrl}/api/state`);
    const state = (await response.json()) as { requestToken?: string };

    // Then the browser receives a non-empty process token and defensive headers
    expect(state.requestToken).toMatch(/^[a-f0-9]{64}$/);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("returns a sanitized 400 for a malformed Host and remains healthy", async () => {
    // Given a raw HTTP request whose Host cannot be parsed as a URL authority
    // When it reaches the live application server
    const response = await rawGet("%");

    // Then it receives a bounded client error without crashing the server
    expect(response.status).toBe(400);
    expect(response.body).toBe('{"error":"Invalid Host header."}');
    expect(response.body).not.toContain("TypeError");
    expect((await fetch(`${baseUrl}/api/state`)).status).toBe(200);
  });

  it("rejects a non-loopback Host on read-only state requests", async () => {
    // Given a DNS-rebinding-shaped Host on a GET route
    // When state is requested directly over a raw socket
    const response = await rawGet("attacker.example");

    // Then the request is rejected before state or request-token disclosure
    expect(response.status).toBe(403);
    expect(response.body).toBe('{"error":"Request host is not allowed."}');
    expect(response.body).not.toContain("requestToken");
  });

  it("accepts a valid same-origin JSON mutation", async () => {
    // Given valid same-origin security headers
    // When the live scan endpoint is called
    const response = await securePost(
      "/api/scan",
      JSON.stringify({ since: "2026-01-01", until: "2026-01-02" }),
    );

    // Then it succeeds through the real route
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("rejects a hostile origin before route execution", async () => {
    // Given a valid token with a hostile browser origin
    // When a mutation is attempted
    const response = await securePost("/api/scan", "{}", { origin: "https://evil.example" });

    // Then the request is forbidden
    expect(response.status).toBe(403);
  });

  it("rejects requests without a browser origin", async () => {
    // Given a mutation without an Origin header
    // When it reaches the live server
    const response = await sendRequest("/api/scan", "{}", {
      "content-type": "application/json",
      "x-neogent-request": "neogent-ui",
      "x-neogent-request-token": requestToken,
    });

    // Then it is forbidden
    expect(response.status).toBe(403);
  });

  it("rejects an untrusted Host header", async () => {
    // Given a request routed to loopback with an untrusted Host
    // When the live server receives it
    const response = await securePost("/api/scan", "{}", { host: "evil.example" });

    // Then it is forbidden
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("rejects simple cross-site content types", async () => {
    // Given a simple request content type
    // When a mutation is attempted
    const response = await sendRequest("/api/scan", "{}", {
      "content-type": "text/plain",
      origin: "https://evil.example",
    });

    // Then it cannot reach the JSON route
    expect(response.status).toBe(415);
  });

  it("rejects a missing request token", async () => {
    // Given an otherwise valid same-origin request
    // When its process token is missing
    const response = await securePost("/api/scan", "{}", { "x-neogent-request-token": "" });

    // Then the request is forbidden
    expect(response.status).toBe(403);
  });

  it("rejects a missing custom UI header", async () => {
    // Given an otherwise valid same-origin request
    // When its custom UI marker is missing
    const response = await securePost("/api/scan", "{}", { "x-neogent-request": "" });

    // Then the request is forbidden
    expect(response.status).toBe(403);
  });

  it("rejects a mismatched request token", async () => {
    // Given an otherwise valid same-origin request
    // When its process token is incorrect
    const response = await securePost("/api/scan", "{}", {
      "x-neogent-request-token": "0".repeat(64),
    });

    // Then the request is forbidden
    expect(response.status).toBe(403);
  });

  it("returns a stable client error for malformed JSON", async () => {
    // Given malformed JSON
    // When it crosses the live request boundary
    const response = await securePost("/api/scan", "{");

    // Then parsing fails without an internal exception response
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON request body." });
  });

  it("rejects oversized bodies and remains healthy", async () => {
    // Given a body beyond the configured request limit
    // When it is submitted
    const response = await securePost("/api/scan", JSON.stringify({ value: "x".repeat(70_000) }));

    // Then it is rejected and a following valid request still works
    expect(response.status).toBe(413);
    const healthy = await fetch(`${baseUrl}/api/state`);
    expect(healthy.status).toBe(200);
  });

  it("rejects caller-selected credential names and model destinations", async () => {
    // Given an attacker-shaped provider draft
    // When it tries to select an environment secret and destination
    const requestsBefore = providerRequests.length;
    const response = await securePost(
      "/api/models",
      JSON.stringify({
        provider: "custom",
        baseUrl: providerBaseUrl,
        apiKeyEnv: "HOME",
      }),
    );

    // Then the boundary rejects it before any provider call
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain(process.env.HOME);
    expect(providerRequests).toHaveLength(requestsBefore);
  });

  it("uses a saved custom destination through the real provider protocol", async () => {
    // Given a custom loopback provider explicitly saved through the protected API
    const saved = await securePost(
      "/api/config",
      JSON.stringify({ provider: "custom", baseUrl: providerBaseUrl }),
    );
    expect(saved.status).toBe(200);
    const requestsBefore = providerRequests.length;

    // When models are requested using the exact saved destination
    const response = await securePost(
      "/api/models",
      JSON.stringify({ provider: "custom", baseUrl: providerBaseUrl }),
    );

    // Then the app uses the real HTTP protocol exactly once and normalizes the response
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: ["wire-model"] });
    expect(providerRequests.slice(requestsBefore)).toEqual(["/v1/models"]);
  });

  it("does not expose upstream response details", async () => {
    // Given a saved provider whose real wire response contains an internal path
    providerStatus = 500;

    // When the model-list request receives that upstream error
    const response = await securePost(
      "/api/models",
      JSON.stringify({ provider: "custom", baseUrl: providerBaseUrl }),
    );
    providerStatus = 200;

    // Then only the bounded provider error is returned
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Custom (OpenAI-compatible) returned 500 listing models.",
    });
  });

  it("rejects token-bearing fields loaded from persisted configuration", async () => {
    // Given a manually edited config containing a legacy credential-selector field
    const tokenMarker = "persisted-secret-marker";
    await writeFile(
      configPath,
      JSON.stringify({
        roots: [stateRoot],
        emails: ["developer@example.com"],
        provider: "ollama",
        model: "wire-model",
        apiKeyEnv: tokenMarker,
      }),
    );

    // When state is loaded through the real HTTP route
    const response = await fetch(`${baseUrl}/api/state`);
    const state = (await response.json()) as {
      config?: { provider?: string; roots?: string[] };
    };
    const serialized = JSON.stringify(state);

    // Then the invalid file falls back safely and the marker is never returned
    expect(response.status).toBe(200);
    expect(serialized).not.toContain(tokenMarker);
    expect(state.config).toMatchObject({ provider: "ollama", roots: [stateRoot] });
    await writeFile(configPath, JSON.stringify({ roots: [], emails: [] }));
  });

  it("rejects invalid configuration shapes without changing server health", async () => {
    // Given configuration values with the wrong boundary types
    // When they are submitted to the real configuration route
    const response = await securePost("/api/config", JSON.stringify({ roots: "not-an-array" }));

    // Then the request is a client error and the server remains responsive
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request body." });
    expect((await fetch(`${baseUrl}/api/state`)).status).toBe(200);
  });

  it("rejects unknown providers before attempting an outbound request", async () => {
    // Given an unknown provider identifier
    // When models are requested
    const response = await securePost("/api/models", JSON.stringify({ provider: "unknown" }));

    // Then the provider boundary rejects it
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request body." });
  });

  it("rejects unknown persisted providers and unsafe custom URLs", async () => {
    // Given unsupported provider configuration and a non-loopback plaintext destination
    // When each is submitted to the live configuration route
    const unknownProvider = await securePost(
      "/api/config",
      JSON.stringify({ provider: "unknown" }),
    );
    const unsafeUrl = await securePost(
      "/api/config",
      JSON.stringify({ provider: "custom", baseUrl: "http://169.254.169.254/latest" }),
    );

    // Then neither configuration crosses the persistence boundary
    expect(unknownProvider.status).toBe(400);
    expect(unsafeUrl.status).toBe(400);
  });

  it("cannot override a preset provider destination", async () => {
    // Given a preset provider paired with an attacker-selected loopback destination
    const requestsBefore = providerRequests.length;

    // When it is saved through the protected configuration route
    const response = await securePost(
      "/api/config",
      JSON.stringify({ provider: "openai", baseUrl: providerBaseUrl }),
    );
    const saved = (await response.json()) as { baseUrl?: string; provider?: string };

    // Then the override is discarded without contacting the attacker-selected destination
    expect(response.status).toBe(200);
    expect(saved).toMatchObject({ provider: "openai", baseUrl: "" });
    expect(providerRequests).toHaveLength(requestsBefore);
  });

  it("creates and repairs the temporary config file with owner-only permissions", async () => {
    const { loadConfig, saveConfig } = await import("../../server/config.ts");

    // Given no config file, saving creates one without group or other access
    await rm(configPath, { force: true });
    await saveConfig({ roots: [stateRoot], emails: ["developer@example.com"] });
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);

    // Given an existing config whose permissions were widened
    // When loading and saving cross the persistence boundary
    await chmod(configPath, 0o644);
    await loadConfig();
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    await chmod(configPath, 0o666);
    await saveConfig({ reportStyle: "safe" });

    // Then the existing file is repaired without changing its configured data
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    await expect(loadConfig()).resolves.toMatchObject({
      roots: [stateRoot],
      emails: ["developer@example.com"],
      reportStyle: "safe",
    });
  });
});

function rawGet(host: string): Promise<{ readonly status: number; readonly body: string }> {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: address.port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`GET /api/state HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk: string) => {
      response += chunk;
    });
    socket.on("end", () => {
      const [headers = "", encodedBody = ""] = response.split("\r\n\r\n", 2);
      const status = Number(headers.split("\r\n", 1)[0]?.split(" ", 3)[1] ?? 0);
      const body = /\r\ntransfer-encoding:\s*chunked\r\n/i.test(`\r\n${headers}\r\n`)
        ? decodeChunked(encodedBody)
        : encodedBody;
      resolve({ status, body });
    });
    socket.on("error", reject);
  });
}

function decodeChunked(encoded: string): string {
  const separator = encoded.indexOf("\r\n");
  if (separator < 0) return "";
  const size = Number.parseInt(encoded.slice(0, separator), 16);
  if (!Number.isFinite(size) || size <= 0) return "";
  const chunkStart = separator + 2;
  const chunkEnd = chunkStart + size;
  return encoded.slice(chunkStart, chunkEnd) + decodeChunked(encoded.slice(chunkEnd + 2));
}

function sendRequest(pathname: string, body: string, headers: Record<string, string>) {
  return new Promise<{
    readonly json: () => Promise<unknown>;
    readonly status: number;
  }>((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const request = httpRequest(
      url,
      {
        method: "POST",
        headers,
      },
      (response) => {
        let chunks: readonly Buffer[] = [];
        response.on("data", (chunk) => {
          chunks = [...chunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)];
        });
        response.on("end", () => {
          const payload = Buffer.concat(chunks).toString("utf8");
          resolve({
            json: async () => JSON.parse(payload) as unknown,
            status: response.statusCode ?? 0,
          });
        });
      },
    );
    request.on("error", reject);
    request.write(body);
    request.end();
  });
}
