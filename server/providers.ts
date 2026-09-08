import Anthropic from "@anthropic-ai/sdk";
import { type Config, PROVIDER_PRESETS, type ProviderPreset } from "../shared/types.ts";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly missingKey = false,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface Resolved {
  preset: ProviderPreset;
  baseUrl: string;
  apiKeyEnv: string;
  apiKey: string | undefined;
  model: string;
}

export function resolveProvider(config: Config): Resolved {
  const preset = PROVIDER_PRESETS.find((p) => p.id === config.provider) ?? PROVIDER_PRESETS[0];
  if (!preset) throw new ProviderError("No provider presets are configured");
  const apiKeyEnv = preset.apiKeyEnv;
  return {
    preset,
    baseUrl: (preset.id === "custom" ? config.baseUrl : preset.baseUrl || "").replace(/\/+$/, ""),
    apiKeyEnv,
    apiKey: process.env[apiKeyEnv],
    model: config.model,
  };
}

/** True when the provider is usable - Ollama and friends need no key. */
export function isLocal(baseUrl: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/.test(baseUrl);
}

export function hasCredentials(resolved: Resolved): boolean {
  return Boolean(resolved.apiKey) || isLocal(resolved.baseUrl);
}

function requireKey(resolved: Resolved): void {
  if (hasCredentials(resolved)) return;
  throw new ProviderError(
    `${resolved.apiKeyEnv} is not set. Add it to .env (see .env.example) and restart the server. ` +
      (resolved.preset.docsUrl ? `Get a key at ${resolved.preset.docsUrl}` : ""),
    true,
  );
}

/** Model names change often, so the list is fetched from the provider, never hardcoded. */
export async function listModels(config: Config): Promise<string[]> {
  const resolved = resolveProvider(config);
  requireKey(resolved);

  if (resolved.preset.kind === "anthropic") {
    const client = new Anthropic({ apiKey: resolved.apiKey });
    const page = await client.models.list({ limit: 50 });
    return page.data.map((m) => m.id);
  }

  if (!resolved.baseUrl) throw new ProviderError("No base URL configured for this provider.");
  const response = await fetch(`${resolved.baseUrl}/models`, {
    headers: authHeaders(resolved),
  });
  if (!response.ok) {
    throw new ProviderError(`${resolved.preset.label} returned ${response.status} listing models.`);
  }
  const body = (await response.json()) as { data?: { id?: string }[] };
  return (body.data ?? [])
    .map((m) => m.id ?? "")
    .filter(Boolean)
    .sort();
}

function authHeaders(resolved: Resolved): Record<string, string> {
  return {
    "content-type": "application/json",
    // OpenRouter attributes traffic by these; they are harmless everywhere else.
    "http-referer": "https://github.com/neogent/neogent",
    "x-title": "neogent",
    ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
  };
}

export interface CompletionRequest {
  system: string;
  user: string;
  config: Config;
  signal?: AbortSignal;
}

export async function* streamCompletion({
  system,
  user,
  config,
  signal,
}: CompletionRequest): AsyncGenerator<string> {
  const resolved = resolveProvider(config);
  requireKey(resolved);
  if (!resolved.model) {
    throw new ProviderError("No model selected. Pick one in Settings.");
  }

  if (resolved.preset.kind === "anthropic") {
    yield* streamAnthropic(resolved, system, user, signal);
  } else {
    yield* streamOpenAICompatible(resolved, system, user, signal);
  }
}

async function* streamAnthropic(
  resolved: Resolved,
  system: string,
  user: string,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const client = new Anthropic({ apiKey: resolved.apiKey });
  const parameters = {
    model: resolved.model,
    max_tokens: 8000,
    thinking: { type: "adaptive" as const },
    system,
    messages: [{ role: "user" as const, content: user }],
  };
  const stream = signal
    ? client.messages.stream(parameters, { signal })
    : client.messages.stream(parameters);

  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      yield event.delta.text;
    }
  }

  const final = await stream.finalMessage();
  if (final.stop_reason === "refusal") {
    throw new ProviderError("The model declined to write this report. Try a narrower date range.");
  }
}

/**
 * Deliberately minimal request body: model, messages, stream. Reasoning models
 * on several providers reject `temperature` and `max_tokens`, and omitting them
 * is what lets one adapter serve OpenAI, OpenRouter, Gemini, Groq and Ollama alike.
 */
async function* streamOpenAICompatible(
  resolved: Resolved,
  system: string,
  user: string,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  if (!resolved.baseUrl) throw new ProviderError("No base URL configured for this provider.");

  const response = await fetch(`${resolved.baseUrl}/chat/completions`, {
    method: "POST",
    headers: authHeaders(resolved),
    body: JSON.stringify({
      model: resolved.model,
      stream: true,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
    signal,
  });

  if (!response.ok || !response.body) {
    throw new ProviderError(
      `${resolved.preset.label} returned ${response.status} while generating the report.`,
    );
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;

    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        let parsed: {
          choices?: { delta?: { content?: string | null } }[];
          error?: { message?: string };
        };
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue; // keep-alive comment or a partial frame we will see again
        }

        if (parsed.error) throw new ProviderError("The provider reported a streaming error.");
        const text = parsed.choices?.[0]?.delta?.content;
        if (text) yield text;
      }
    }
  }
}
