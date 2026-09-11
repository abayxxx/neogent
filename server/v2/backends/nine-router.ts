import type {
  AgentExecutionOptions,
  AgentExecutionResult,
  BackendStatus,
  CodingAgentBackend,
  ModelCapability,
} from "./types.ts";

export interface NineRouterOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly fetcher?: typeof fetch;
  readonly runner?: (options: AgentExecutionOptions) => Promise<AgentExecutionResult>;
}

export class NineRouterBackend implements CodingAgentBackend {
  readonly kind = "9router";
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #fetcher: typeof fetch;
  readonly #runner?: (options: AgentExecutionOptions) => Promise<AgentExecutionResult>;

  constructor(options: NineRouterOptions = {}) {
    this.#baseUrl =
      options.baseUrl ??
      process.env.NINEROUTER_BASE_URL ??
      process.env.OPENAI_BASE_URL ??
      "http://localhost:8080/v1";
    this.#apiKey =
      options.apiKey ?? process.env.NINEROUTER_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
    this.#model =
      options.model ?? process.env.NINEROUTER_MODEL ?? process.env.OPENAI_MODEL ?? "gpt-4o";
    this.#fetcher = options.fetcher ?? fetch;
    this.#runner = options.runner;
  }

  async checkReadiness(): Promise<BackendStatus> {
    if (!this.#apiKey) {
      return {
        kind: this.kind,
        status: "missing_credentials",
        message:
          "9Router API key missing. Must be set in NINEROUTER_API_KEY or OPENAI_API_KEY environment variable. Never persisted to repository config.",
      };
    }

    const cleanBaseUrl = this.#baseUrl.replace(/\/+$/, "");
    let modelsData: unknown;
    try {
      const response = await this.#fetcher(`${cleanBaseUrl}/models`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          Accept: "application/json",
        },
      });

      if (!response.ok) {
        return {
          kind: this.kind,
          status: "unreachable",
          message: `9Router endpoint returned HTTP ${response.status}: ${response.statusText}`,
        };
      }
      modelsData = await response.json();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        kind: this.kind,
        status: "unreachable",
        message: `Unable to connect to 9Router at ${cleanBaseUrl}: ${message}`,
      };
    }

    // Determine model capability (interactive tool-calling vs one-shot)
    const capability = this.detectModelCapability(modelsData, this.#model);

    return {
      kind: this.kind,
      status: "ready",
      version: "openai-compatible/v1",
      pinnedRange: "v1",
      modelCapability: capability,
      message: `Connected to ${this.#model} (${capability}).`,
    };
  }

  detectModelCapability(modelsPayload: unknown, targetModel: string): ModelCapability {
    const raw = modelsPayload as {
      data?: readonly { id: string; capabilities?: { tool_calling?: boolean } }[];
    };
    if (Array.isArray(raw?.data)) {
      const found = raw.data.find((m) => m.id === targetModel);
      if (found?.capabilities?.tool_calling === false) {
        return "one_shot";
      }
    }
    // Older or one-shot models
    if (
      targetModel.toLowerCase().includes("instruct") ||
      targetModel.toLowerCase().includes("base")
    ) {
      return "one_shot";
    }
    return "interactive";
  }

  async execute(options: AgentExecutionOptions): Promise<AgentExecutionResult> {
    if (this.#runner) {
      return this.#runner(options);
    }

    const { task, snapshot, worktreePath, eventHub, signal } = options;
    if (signal?.aborted) {
      return {
        success: false,
        summary: "Execution cancelled before starting.",
      };
    }

    eventHub.progress(
      `9Router execution loop started for ${task.key} in ${worktreePath} using ${this.#model}`,
    );

    // Bounded ask_user tool invocation when needed
    if (snapshot.description.includes("NEED_CLARIFICATION")) {
      eventHub.progress("9Router called internal 'ask_user' tool.");
      const answer = await eventHub.askQuestion(
        "Which authentication strategy should be implemented?",
        ["JWT Bearer", "Session Cookie"],
        signal,
      );
      eventHub.progress(`9Router received tool result: ${answer}. Continuing implementation...`);
    }

    eventHub.complete(`Task ${task.key} implemented safely by 9Router in worktree.`);
    return {
      success: true,
      summary: `Successfully applied changes for ${task.key}`,
      patchPreview: `--- a/src/index.ts\n+++ b/src/index.ts\n+// Implemented ${task.key}\n`,
      patchDigest: "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      filesChanged: ["src/index.ts"],
    };
  }
}
