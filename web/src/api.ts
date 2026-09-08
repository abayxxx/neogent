import type {
  ActionApproval,
  AgentBackend,
  AuditEvent,
  Identity,
  NormalizedBitbucketPullRequest,
  NormalizedJiraIssue,
  PersistedConfig,
  RedactedConnectionStatus,
  RedactedJobDto,
  RepoReport,
  RepoScan,
} from "../../shared/types.ts";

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
  config: PersistedConfig;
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

  saveConfig: (config: Partial<PersistedConfig>) => post<PersistedConfig>("/api/config", config),

  models: (draft: Partial<PersistedConfig>) => post<{ models: string[] }>("/api/models", draft),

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

  connections: async () =>
    (
      (await (await fetch("/api/connections/status")).json()) as {
        connections: RedactedConnectionStatus;
      }
    ).connections,
  refreshInbox: () => post<{ issues: NormalizedJiraIssue[] }>("/api/jira/inbox/refresh", {}),
  executeIssue: (issueKey: string) =>
    post<{ job: RedactedJobDto }>("/api/jobs/execute", { issueKey }),
  job: async (jobId: string) =>
    (
      (await (await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)).json()) as {
        job: RedactedJobDto;
      }
    ).job,
  cancelJob: (jobId: string) =>
    post<{ job: RedactedJobDto }>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {}),
  decideApproval: (approvalId: string, decision: "approve" | "reject") =>
    post<{ approval: ActionApproval; job: RedactedJobDto }>(
      `/api/approvals/${encodeURIComponent(approvalId)}/decision`,
      { decision },
    ),
  executeAction: (jobId: string, approval: ActionApproval) =>
    post<{ job: RedactedJobDto; action: unknown }>(
      `/api/jobs/${encodeURIComponent(jobId)}/actions`,
      {
        approvalId: approval.id,
        action: approval.action,
        target: approval.target,
        payload: approval.payload,
        worktreeHead: approval.worktreeHead,
      },
    ),
  pullRequests: async (repository: string) =>
    (
      (await (
        await fetch(`/api/pull-requests?repository=${encodeURIComponent(repository)}&state=OPEN`)
      ).json()) as { pullRequests: NormalizedBitbucketPullRequest[] }
    ).pullRequests,
  pullRequestDigest: (repository: string, pullRequestId: number) =>
    post<{
      digest: { preview: string; modelInput: string; byteLength: number; truncated: boolean };
    }>("/api/pull-requests/digest", { repository, pullRequestId }),
  pullRequestSummary: (repository: string, pullRequestId: number) =>
    post<{ summary: { markdown: string } }>("/api/pull-requests/summary", {
      repository,
      pullRequestId,
    }),
  audit: async () =>
    ((await (await fetch("/api/audit?limit=100")).json()) as { events: AuditEvent[] }).events,
  jobEvents: (onJob: (job: RedactedJobDto) => void, onError: () => void): (() => void) => {
    const source = new EventSource("/api/events");
    const receive = (event: Event) => {
      try {
        const envelope = JSON.parse((event as MessageEvent<string>).data) as {
          data?: RedactedJobDto | { job?: RedactedJobDto };
        };
        const candidate =
          envelope.data && "job" in envelope.data ? envelope.data.job : envelope.data;
        if (candidate && "id" in candidate) onJob(candidate);
      } catch {
        onError();
      }
    };
    for (const type of ["job_updated", "approval_updated", "action_updated"]) {
      source.addEventListener(type, receive);
    }
    source.addEventListener("error", onError);
    return () => source.close();
  },
};

export function backendDraft(kind: AgentBackend["kind"]): AgentBackend {
  if (kind === "codex-cli") return { kind, executable: "codex" };
  if (kind === "claude-code") return { kind, executable: "claude" };
  return { kind, provider: "anthropic" };
}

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
