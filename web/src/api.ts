import type { Config, Identity, RepoReport, RepoScan } from "../../shared/types.ts";

async function post<T>(url: string, payload: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-neogent-request": "neogent-ui",
      "x-neogent-request-token": requestToken,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok)
    throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
  return response.json() as Promise<T>;
}

export interface AppState {
  config: Config;
  suggestedRoots: string[];
  hasApiKey: boolean;
  apiKeyEnv: string;
  providerLabel: string;
  configured: boolean;
  requestToken: string;
}

let requestToken = "";

export const api = {
  state: async (): Promise<AppState> => {
    const state = (await (await fetch("/api/state")).json()) as AppState;
    requestToken = state.requestToken;
    return state;
  },

  saveConfig: (config: Partial<Config>) => post<Config>("/api/config", config),

  models: (draft: Partial<Config>) => post<{ models: string[] }>("/api/models", draft),

  identities: (roots: string[], scanDepth: number) =>
    post<{ repos: { path: string; name: string }[]; identities: Identity[] }>("/api/identities", {
      roots,
      scanDepth,
    }),

  scan: (since: string, until: string) => post<RepoScan[]>("/api/scan", { since, until }),

  preview: (repos: string[], since: string, until: string) =>
    post<{ repos: RepoReport[]; digest: string; estimatedTokens: number }>("/api/preview", {
      repos,
      since,
      until,
    }),
};

type StreamEvents = {
  onProgress: (repo: string | null) => void;
  onText: (text: string) => void;
  onError: (message: string) => void;
  onDone: () => void;
};

/** Reads the SSE report stream. Written by hand - it is ~20 lines and one less dependency. */
export async function streamReport(
  repos: string[],
  since: string,
  until: string,
  events: StreamEvents,
): Promise<void> {
  const response = await fetch("/api/report", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-neogent-request": "neogent-ui",
      "x-neogent-request-token": requestToken,
    },
    body: JSON.stringify({ repos, since, until }),
  });
  if (!response.body) throw new Error("No response stream");

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;

    // SSE frames are separated by a blank line; keep the trailing partial frame.
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      const name = frame.match(/^event: (.+)$/m)?.[1];
      const raw = frame.match(/^data: (.*)$/m)?.[1];
      if (!name || raw === undefined) continue;
      const data = JSON.parse(raw);
      if (name === "text") events.onText(data as string);
      else if (name === "progress") events.onProgress((data as { repo: string | null }).repo);
      else if (name === "error") events.onError((data as { message: string }).message);
      else if (name === "done") events.onDone();
    }
  }
}
