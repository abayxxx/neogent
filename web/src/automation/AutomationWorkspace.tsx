import { useCallback, useEffect, useState } from "react";
import type {
  AgentBackend,
  AuditEvent,
  AutomationPolicy,
  NormalizedBitbucketPullRequest,
  NormalizedJiraIssue,
  PersistedConfig,
  RedactedConnectionStatus,
  RedactedJobDto,
  RepositoryMapping,
} from "../../../shared/types.ts";
import { api, backendDraft } from "../api.ts";
import { Markdown } from "../markdown.tsx";

interface Props {
  readonly config: PersistedConfig;
  readonly onConfigSaved: () => Promise<void>;
}

const toggles: readonly [keyof AutomationPolicy, string][] = [
  ["autoCommit", "Commit changes"],
  ["autoPush", "Push branch"],
  ["autoCreatePullRequest", "Create pull request"],
  ["autoCommentJira", "Comment on Jira"],
  ["autoTransitionJira", "Transition Jira issue"],
];
const EXTERNAL_POLL_INTERVAL_MS = 60_000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : "The operation failed.";
}

function shellQuote(argument: string): string {
  return `'${argument.replaceAll("'", `'\\''`)}'`;
}

export function AutomationWorkspace({ config, onConfigSaved }: Props) {
  const [connections, setConnections] = useState<RedactedConnectionStatus | null>(null);
  const [issues, setIssues] = useState<readonly NormalizedJiraIssue[]>([]);
  const [job, setJob] = useState<RedactedJobDto | null>(null);
  const [audit, setAudit] = useState<readonly AuditEvent[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const activeJobId = job?.id;

  const refreshStatus = useCallback(async () => {
    try {
      const [nextConnections, nextAudit] = await Promise.all([api.connections(), api.audit()]);
      setConnections(nextConnections);
      setAudit(nextAudit);
    } catch (cause) {
      setError(message(cause));
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (!activeJobId) return;
    const jobId = activeJobId;
    let active = true;
    const refreshJob = async () => {
      try {
        const changed = await api.job(jobId);
        if (active) setJob(changed);
      } catch (cause) {
        if (active) setError(message(cause));
      }
    };
    const closeEvents = api.jobEvents(
      (changed) => {
        if (active && changed.id === jobId) {
          setJob(changed);
          void api.audit().then((events) => active && setAudit(events));
        }
      },
      () => void refreshJob(),
    );
    const poll = window.setInterval(() => void refreshJob(), 2_000);
    return () => {
      active = false;
      closeEvents();
      window.clearInterval(poll);
    };
  }, [activeJobId]);

  const loadInbox = useCallback(async (showBusy: boolean) => {
    if (showBusy) setBusy(true);
    setError("");
    try {
      setIssues((await api.refreshInbox()).issues);
    } catch (cause) {
      setError(message(cause));
    } finally {
      if (showBusy) setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!connections?.jira.authenticated) return;
    let inFlight = false;
    const poll = window.setInterval(() => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      void loadInbox(false).finally(() => {
        inFlight = false;
      });
    }, EXTERNAL_POLL_INTERVAL_MS);
    return () => window.clearInterval(poll);
  }, [connections?.jira.authenticated, loadInbox]);

  async function executeIssue(issueKey: string) {
    setBusy(true);
    setError("");
    try {
      setJob((await api.executeIssue(issueKey)).job);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="automation-grid">
      <div className="stack">
        <ConnectionPanel
          config={config}
          connections={connections}
          onSaved={async () => {
            await onConfigSaved();
            await refreshStatus();
          }}
        />
        <PolicyPanel config={config} onConfigSaved={onConfigSaved} />
        <MappingPanel config={config} onConfigSaved={onConfigSaved} />
      </div>
      <div className="stack">
        {error && (
          <div className="banner error" role="alert">
            {error}
          </div>
        )}
        <section className="panel" aria-labelledby="jira-inbox-title">
          <div className="section-head">
            <div>
              <h2 id="jira-inbox-title">Jira inbox</h2>
              <p className="hint">Assigned Cloud issues remain untrusted until classified.</p>
            </div>
            <button
              type="button"
              className="primary compact"
              onClick={() => void loadInbox(true)}
              disabled={busy}
            >
              Refresh inbox
            </button>
          </div>
          <p className="hint">Auto-refreshes every 60 seconds while this tab is visible.</p>
          {issues.length === 0 ? (
            <p className="placeholder small">No issues loaded.</p>
          ) : (
            <ul className="work-list">
              {issues.map((issue) => (
                <li key={issue.id}>
                  <div>
                    <strong>{issue.key}</strong> {issue.summary}
                    <span className="meta-line">
                      {issue.issueType} · {issue.status}
                    </span>
                  </div>
                  <button type="button" onClick={() => executeIssue(issue.key)} disabled={busy}>
                    Classify &amp; run
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        {job && <JobReview job={job} onChanged={setJob} />}
        <PullRequestBrowser />
        <AuditHistory events={audit} />
      </div>
    </div>
  );
}

function ConnectionPanel({
  config,
  connections,
  onSaved,
}: {
  readonly config: PersistedConfig;
  readonly connections: RedactedConnectionStatus | null;
  readonly onSaved: () => Promise<void>;
}) {
  const [jiraBaseUrl, setJiraBaseUrl] = useState(config.jira.baseUrl);
  const [workspace, setWorkspace] = useState(config.bitbucket.workspace);
  const [backend, setBackend] = useState<AgentBackend["kind"]>(config.agentBackend.kind);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      await api.saveConfig({
        jira: { ...config.jira, baseUrl: jiraBaseUrl },
        bitbucket: { ...config.bitbucket, workspace },
        agentBackend: backendDraft(backend),
      });
      await onSaved();
    } finally {
      setSaving(false);
    }
  }

  const agent = connections?.agent;
  return (
    <section className="panel" aria-labelledby="connections-title">
      <h2 id="connections-title">Connections &amp; agent</h2>
      <Status label="Jira Cloud" ready={connections?.jira.authenticated} />
      <Status label="Bitbucket Cloud" ready={connections?.bitbucket.authenticated} />
      <Status
        label={agent?.kind === "direct-api" ? "API provider" : "Coding CLI"}
        ready={agent?.kind === "direct-api" ? agent.configured : agent?.status === "authenticated"}
      />
      {agent && "status" in agent && agent.status !== "authenticated" && agent.loginCommand && (
        <p className="login-help">
          Run <code>{agent.loginCommand}</code> in your terminal. Never paste a CLI token here.
        </p>
      )}
      <label className="block">
        Jira site URL
        <input
          value={jiraBaseUrl}
          onChange={(event) => setJiraBaseUrl(event.target.value)}
          placeholder="https://team.atlassian.net"
        />
      </label>
      <label className="block">
        Bitbucket workspace
        <input value={workspace} onChange={(event) => setWorkspace(event.target.value)} />
      </label>
      <label className="block">
        Coding agent
        <select
          value={backend}
          onChange={(event) => setBackend(event.target.value as AgentBackend["kind"])}
        >
          <option value="codex-cli">Codex login</option>
          <option value="claude-code">Claude login</option>
          <option value="direct-api">API key fallback</option>
        </select>
      </label>
      <button type="button" className="primary" onClick={save} disabled={saving}>
        Save connections
      </button>
    </section>
  );
}

function Status({ label, ready }: { readonly label: string; readonly ready?: boolean }) {
  return (
    <div className="status-row">
      <span>{label}</span>
      <span className={`status-pill ${ready ? "ready" : "offline"}`}>
        {ready ? "Ready" : "Not ready"}
      </span>
    </div>
  );
}

function PolicyPanel({ config, onConfigSaved }: Props) {
  const [policy, setPolicy] = useState(config.automation);
  const [saving, setSaving] = useState(false);

  async function update(key: keyof AutomationPolicy, enabled: boolean) {
    const next = { ...policy, [key]: enabled };
    setPolicy(next);
    setSaving(true);
    try {
      await api.saveConfig({ automation: next });
      await onConfigSaved();
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="policy-title">
      <h2 id="policy-title">Automation policy</h2>
      <p className="banner warn">
        Every durable or remote action starts off. Enabling an action never skips an earlier manual
        prerequisite.
      </p>
      {toggles.map(([key, label]) => (
        <label className="toggle-row" key={key}>
          <span>{label}</span>
          <input
            type="checkbox"
            checked={policy[key]}
            disabled={saving}
            onChange={(event) => void update(key, event.target.checked)}
          />
        </label>
      ))}
    </section>
  );
}

function MappingPanel({ config, onConfigSaved }: Props) {
  const [project, setProject] = useState("");
  const [repository, setRepository] = useState("");
  const [bitbucketRepository, setBitbucketRepository] = useState("");

  async function addMapping() {
    const mapping: RepositoryMapping = {
      jiraProjectKey: project,
      localRepository: repository,
      bitbucketWorkspace: config.bitbucket.workspace,
      bitbucketRepository,
    };
    await api.saveConfig({ mappings: [...config.mappings, mapping] });
    setProject("");
    setRepository("");
    setBitbucketRepository("");
    await onConfigSaved();
  }

  return (
    <section className="panel" aria-labelledby="mappings-title">
      <h2 id="mappings-title">Repository mappings</h2>
      <ul className="compact-list">
        {config.mappings.map((mapping) => (
          <li key={`${mapping.jiraProjectKey}:${mapping.jiraComponent ?? ""}`}>
            <strong>{mapping.jiraProjectKey}</strong> → {mapping.bitbucketWorkspace}/
            {mapping.bitbucketRepository}
          </li>
        ))}
      </ul>
      <label className="block">
        Jira project key
        <input value={project} onChange={(event) => setProject(event.target.value.toUpperCase())} />
      </label>
      <label className="block">
        Local repository
        <input value={repository} onChange={(event) => setRepository(event.target.value)} />
      </label>
      <label className="block">
        Bitbucket repository
        <input
          value={bitbucketRepository}
          onChange={(event) => setBitbucketRepository(event.target.value)}
        />
      </label>
      <button
        type="button"
        onClick={addMapping}
        disabled={!project || !repository || !bitbucketRepository || !config.bitbucket.workspace}
      >
        Add mapping
      </button>
    </section>
  );
}

function JobReview({
  job,
  onChanged,
}: {
  readonly job: RedactedJobDto;
  readonly onChanged: (job: RedactedJobDto) => void;
}) {
  const [error, setError] = useState("");
  const recoveryCommands = job.execution?.recovery
    ? [job.execution.recovery.removeWorktree, job.execution.recovery.deleteBranch]
        .map((command) => command.map(shellQuote).join(" "))
        .join("\n")
    : "";
  async function cancel() {
    try {
      onChanged((await api.cancelJob(job.id)).job);
    } catch (cause) {
      setError(message(cause));
    }
  }
  async function decide(decision: "approve" | "reject") {
    if (!job.pendingApproval) return;
    try {
      onChanged((await api.decideApproval(job.pendingApproval.id, decision)).job);
    } catch (cause) {
      setError(message(cause));
    }
  }
  async function executeApproved() {
    if (!job.pendingApproval) return;
    try {
      onChanged((await api.executeAction(job.id, job.pendingApproval)).job);
    } catch (cause) {
      setError(message(cause));
    }
  }
  return (
    <section className="panel" aria-labelledby="job-review-title">
      <div className="section-head">
        <h2 id="job-review-title">Job review · {job.issueKey}</h2>
        <span className="status-pill">{job.state.replaceAll("_", " ")}</span>
      </div>
      {job.classification && (
        <p>
          <strong>{job.classification.kind}</strong> · {job.classification.reason} (
          {Math.round(job.classification.confidence * 100)}%)
        </p>
      )}
      {job.execution && (
        <>
          <p>{job.execution.summary}</p>
          {job.execution.patchPreview !== undefined && (
            <details open>
              <summary>Patch preview{job.execution.patchTruncated ? " (truncated)" : ""}</summary>
              <pre>{job.execution.patchPreview || "No textual diff."}</pre>
            </details>
          )}
          <ul className="compact-list">
            {job.execution.validations.map((validation) => (
              <li key={validation.name}>
                <details>
                  <summary>
                    {validation.name}: {validation.status}
                  </summary>
                  <pre>{validation.output || "No validation output."}</pre>
                </details>
              </li>
            ))}
          </ul>
          {job.execution.recovery && (
            <details>
              <summary>Recovery and cleanup</summary>
              <p>{job.execution.recovery.note}</p>
              <pre>{recoveryCommands}</pre>
              <button
                type="button"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(recoveryCommands)
                    .catch(() => setError("Copy failed. Select the commands above manually."))
                }
              >
                Copy cleanup commands
              </button>
            </details>
          )}
        </>
      )}
      {job.pendingApproval && (
        <div className="approval-card">
          <h3>Exact action approval</h3>
          <dl>
            <dt>Action</dt>
            <dd>{job.pendingApproval.action}</dd>
            <dt>Target</dt>
            <dd>{job.pendingApproval.target}</dd>
            <dt>Payload</dt>
            <dd>
              <pre>{JSON.stringify(job.pendingApproval.payload ?? null, null, 2)}</pre>
            </dd>
            <dt>Worktree HEAD</dt>
            <dd>
              <code>{job.pendingApproval.worktreeHead}</code>
            </dd>
            <dt>Payload digest</dt>
            <dd>
              <code>{job.pendingApproval.payloadDigest}</code>
            </dd>
          </dl>
          {job.pendingApproval.status === "pending" ? (
            <div className="actions">
              <button type="button" className="primary" onClick={() => void decide("approve")}>
                Approve exact action
              </button>
              <button type="button" onClick={() => void decide("reject")}>
                Reject
              </button>
            </div>
          ) : job.pendingApproval.status === "approved" ? (
            <button type="button" className="primary" onClick={() => void executeApproved()}>
              Execute approved action
            </button>
          ) : null}
        </div>
      )}
      {!(["completed", "failed", "cancelled"] as const).includes(job.state as "completed") && (
        <button type="button" onClick={cancel}>
          Cancel job
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function PullRequestBrowser() {
  const [repository, setRepository] = useState("");
  const [pullRequests, setPullRequests] = useState<readonly NormalizedBitbucketPullRequest[]>([]);
  const [digest, setDigest] = useState("");
  const [summary, setSummary] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(
    async (showError = true) => {
      try {
        setPullRequests(await api.pullRequests(repository));
      } catch (cause) {
        if (showError) setError(message(cause));
      }
    },
    [repository],
  );
  useEffect(() => {
    if (!repository) return;
    let inFlight = false;
    const poll = window.setInterval(() => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      void load(false).finally(() => {
        inFlight = false;
      });
    }, EXTERNAL_POLL_INTERVAL_MS);
    return () => window.clearInterval(poll);
  }, [load, repository]);
  async function preview(id: number) {
    try {
      setDigest((await api.pullRequestDigest(repository, id)).digest.preview);
    } catch (cause) {
      setError(message(cause));
    }
  }
  async function summarize(id: number) {
    try {
      setSummary((await api.pullRequestSummary(repository, id)).summary.markdown);
    } catch (cause) {
      setError(message(cause));
    }
  }
  return (
    <section className="panel" aria-labelledby="pr-browser-title">
      <h2 id="pr-browser-title">Read-only pull requests</h2>
      <p className="hint">Existing pull requests can only be viewed, previewed, and summarized.</p>
      <div className="row">
        <input
          aria-label="Bitbucket repository slug"
          value={repository}
          onChange={(event) => setRepository(event.target.value)}
          placeholder="repository-slug"
        />
        <button type="button" onClick={() => void load()} disabled={!repository}>
          Load pull requests
        </button>
      </div>
      <p className="hint">Auto-refreshes every 60 seconds while this tab is visible.</p>
      <ul className="work-list">
        {pullRequests.map((pullRequest) => (
          <li key={pullRequest.id}>
            <span>
              #{pullRequest.id} {pullRequest.title}
            </span>
            <div className="actions">
              <button type="button" onClick={() => void preview(pullRequest.id)}>
                Preview model payload
              </button>
              <button type="button" onClick={() => void summarize(pullRequest.id)}>
                Summarize
              </button>
            </div>
          </li>
        ))}
      </ul>
      {digest && (
        <details className="digest">
          <summary>Exact model payload</summary>
          <pre>{digest}</pre>
        </details>
      )}
      {summary && (
        <div className="markdown">
          <Markdown text={summary} />
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function AuditHistory({ events }: { readonly events: readonly AuditEvent[] }) {
  return (
    <section className="panel" aria-labelledby="audit-title">
      <h2 id="audit-title">Audit history</h2>
      {events.length === 0 ? (
        <p className="placeholder small">No events yet.</p>
      ) : (
        <ol className="audit-list">
          {events.map((event) => (
            <li key={event.id}>
              <time>{new Date(event.occurredAt).toLocaleString()}</time>
              <strong>{event.summary}</strong>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
