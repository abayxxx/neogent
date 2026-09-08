import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listModels,
  ProviderError,
  resolveProvider,
  streamCompletion,
} from "../../server/providers.ts";
import type { Config } from "../../shared/types.ts";

const anthropicMocks = vi.hoisted(() => ({
  list: vi.fn(),
  stream: vi.fn(),
}));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class AnthropicMock {
    readonly models = { list: anthropicMocks.list };
    readonly messages = { stream: anthropicMocks.stream };
  },
}));

const baseConfig: Config = {
  roots: [],
  emails: [],
  provider: "custom",
  model: "custom-model",
  baseUrl: "",
  excludeRepos: [],
  excludePaths: [],
  language: "en",
  scanDepth: 2,
  allBranches: true,
  reportStyle: "",
};

let servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
  servers = [];
  vi.clearAllMocks();
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.LLM_API_KEY;
  delete process.env.OPENAI_API_KEY;
});

async function startProviderServer(
  handler: Parameters<typeof createServer>[0],
): Promise<{ readonly baseUrl: string }> {
  const server = createServer(handler);
  servers = [...servers, server];
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

describe("provider boundary", () => {
  it("lists models through the Anthropic SDK", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";
    anthropicMocks.list.mockResolvedValue({ data: [{ id: "claude-b" }, { id: "claude-a" }] });

    const models = await listModels({ ...baseConfig, provider: "anthropic" });

    expect(models).toEqual(["claude-b", "claude-a"]);
    expect(anthropicMocks.list).toHaveBeenCalledWith({ limit: 50 });
  });

  it("streams only Anthropic text deltas and checks the final response", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";
    const finalMessage = vi.fn().mockResolvedValue({ stop_reason: "end_turn" });
    anthropicMocks.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield { type: "message_start" };
        yield { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } };
        yield { type: "content_block_delta", delta: { type: "text_delta", text: "Answer" } };
      },
      finalMessage,
    });

    const chunks: string[] = [];
    for await (const chunk of streamCompletion({
      system: "system",
      user: "user",
      config: { ...baseConfig, provider: "anthropic", model: "claude-test" },
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(["Answer"]);
    expect(finalMessage).toHaveBeenCalledOnce();
    expect(anthropicMocks.stream).toHaveBeenCalledWith({
      model: "claude-test",
      max_tokens: 8000,
      thinking: { type: "adaptive" },
      system: "system",
      messages: [{ role: "user", content: "user" }],
    });
  });

  it("forwards cancellation to the Anthropic stream", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";
    const controller = new AbortController();
    anthropicMocks.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {},
      finalMessage: vi.fn().mockResolvedValue({ stop_reason: "end_turn" }),
    });
    for await (const _chunk of streamCompletion({
      system: "system",
      user: "user",
      config: { ...baseConfig, provider: "anthropic", model: "claude-test" },
      signal: controller.signal,
    })) {
      // No text events in this fixture.
    }
    expect(anthropicMocks.stream.mock.calls[0]?.[1]).toEqual({ signal: controller.signal });
  });

  it("reports Anthropic refusals with a bounded message", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";
    anthropicMocks.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {},
      finalMessage: vi.fn().mockResolvedValue({ stop_reason: "refusal" }),
    });

    await expect(
      (async () => {
        for await (const _chunk of streamCompletion({
          system: "system",
          user: "user",
          config: { ...baseConfig, provider: "anthropic", model: "claude-test" },
        })) {
          // A refusal must not yield output.
        }
      })(),
    ).rejects.toEqual(
      new ProviderError("The model declined to write this report. Try a narrower date range."),
    );
  });

  it("uses saved loopback providers without forwarding a bearer token", async () => {
    let authorizationHeader: string | undefined;
    const { baseUrl } = await startProviderServer((request, response) => {
      authorizationHeader = request.headers.authorization;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "b-model" }, { id: "a-model" }] }));
    });

    const models = await listModels({ ...baseConfig, baseUrl });

    expect(models).toEqual(["a-model", "b-model"]);
    expect(authorizationHeader).toBeUndefined();
  });

  it("returns bounded upstream errors for model listing", async () => {
    const { baseUrl } = await startProviderServer((_request, response) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "/Users/private/credential.txt" }));
    });

    await expect(listModels({ ...baseConfig, baseUrl })).rejects.toEqual(
      new ProviderError("Custom (OpenAI-compatible) returned 500 listing models."),
    );
  });

  it("rejects remote providers without credentials", async () => {
    await expect(
      listModels({ ...baseConfig, provider: "openai", baseUrl: "https://api.example.com/v1" }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("OPENAI_API_KEY is not set."),
      missingKey: true,
    });
  });

  it("rejects a credentialed provider without a destination", async () => {
    process.env.LLM_API_KEY = "test-key";

    await expect(listModels({ ...baseConfig, baseUrl: "" })).rejects.toEqual(
      new ProviderError("No base URL configured for this provider."),
    );
    delete process.env.LLM_API_KEY;
  });

  it("requires a model before starting a completion", async () => {
    process.env.LLM_API_KEY = "test-key";
    await expect(
      (async () => {
        for await (const _chunk of streamCompletion({
          system: "system",
          user: "user",
          config: { ...baseConfig, model: "" },
        })) {
          // No completion should start without a selected model.
        }
      })(),
    ).rejects.toEqual(new ProviderError("No model selected. Pick one in Settings."));
    delete process.env.LLM_API_KEY;
  });

  it("streams text chunks from an openai-compatible provider", async () => {
    const { baseUrl } = await startProviderServer((request, response) => {
      if (request.url === "/v1/chat/completions") {
        response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        response.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n');
        response.write('data: {"choices":[{"delta":{"content":" world"}}]}\n\n');
        response.end("data: [DONE]\n\n");
        return;
      }

      response.writeHead(404).end();
    });

    const chunks: string[] = [];
    for await (const chunk of streamCompletion({
      system: "system",
      user: "user",
      config: { ...baseConfig, baseUrl },
    })) {
      chunks.push(chunk);
    }

    expect(chunks.join("")).toBe("Hello world");
  });

  it("never reflects provider error payloads from the stream", async () => {
    const { baseUrl } = await startProviderServer((request, response) => {
      if (request.url === "/v1/chat/completions") {
        response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        response.end('data: {"error":{"message":"/Users/private/credential.txt"}}\n\n');
        return;
      }

      response.writeHead(404).end();
    });

    await expect(
      (async () => {
        for await (const _chunk of streamCompletion({
          system: "system",
          user: "user",
          config: { ...baseConfig, baseUrl },
        })) {
          // Stream must fail before yielding any useful text.
        }
      })(),
    ).rejects.toEqual(new ProviderError("The provider reported a streaming error."));
  });

  it("resolves provider metadata from preset env vars only", () => {
    process.env.OPENAI_API_KEY = "test-key";

    const resolved = resolveProvider({ ...baseConfig, provider: "openai", baseUrl: "" });

    expect(resolved.apiKeyEnv).toBe("OPENAI_API_KEY");
    expect(resolved.apiKey).toBe("test-key");
    expect(resolved.baseUrl).toBe("https://api.openai.com/v1");
  });
});
