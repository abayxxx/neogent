import { useCallback, useEffect, useState } from "react";
import { type Config, type Identity, PROVIDER_PRESETS, type RepoScan } from "../../shared/types.ts";
import { type AppState, api, streamReport } from "./api.ts";
import { AutomationWorkspace } from "./automation/AutomationWorkspace.tsx";
import { presets, type Range } from "./dates.ts";
import { Markdown } from "./markdown.tsx";

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [workspace, setWorkspace] = useState<"reports" | "automation">("reports");

  const refresh = useCallback(async () => {
    const next = await api.state();
    setState(next);
    setSetupOpen(!next.configured);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!state) return <main className="shell">Loading…</main>;

  return (
    <main className="shell">
      <header className="topbar">
        <div>
          <h1>neogent</h1>
          <p className="sub">Weekly report from your own commits</p>
        </div>
        <div className="actions top-actions">
          <button
            type="button"
            className={workspace === "reports" ? "chip active" : "chip"}
            onClick={() => {
              setWorkspace("reports");
              setSetupOpen(false);
            }}
          >
            Reports
          </button>
          <button
            type="button"
            className={workspace === "automation" ? "chip active" : "chip"}
            onClick={() => {
              setWorkspace("automation");
              setSetupOpen(false);
            }}
          >
            Agent workspace
          </button>
          <button type="button" className="ghost" onClick={() => setSetupOpen((open) => !open)}>
            {setupOpen ? "Close settings" : "Settings"}
          </button>
        </div>
      </header>

      {!state.hasApiKey && (
        <div className="banner warn">
          <strong>
            <code>{state.apiKeyEnv}</code> is not set.
          </strong>{" "}
          Add it to <code>.env</code> and restart the server to generate reports with{" "}
          {state.providerLabel}. Scanning your repositories works without it.
        </div>
      )}

      {setupOpen ? (
        <Setup state={state} onSaved={refresh} />
      ) : workspace === "automation" ? (
        <AutomationWorkspace config={state.config} onConfigSaved={refresh} />
      ) : (
        <Report config={state.config} hasApiKey={state.hasApiKey} />
      )}
    </main>
  );
}

function Setup({ state, onSaved }: { state: AppState; onSaved: () => Promise<void> }) {
  const [roots, setRoots] = useState(state.config.roots.join("\n"));
  const [depth, setDepth] = useState(state.config.scanDepth);
  const [language, setLanguage] = useState<Config["language"]>(state.config.language);
  const [style, setStyle] = useState(state.config.reportStyle);
  const [provider, setProvider] = useState(state.config.provider);
  const [model, setModel] = useState(state.config.model);
  const [baseUrl, setBaseUrl] = useState(state.config.baseUrl);
  const [models, setModels] = useState<string[]>([]);
  const [modelError, setModelError] = useState("");
  const [loadingModels, setLoadingModels] = useState(false);

  const preset = PROVIDER_PRESETS.find((p) => p.id === provider) ?? PROVIDER_PRESETS[0];
  if (!preset) throw new Error("No provider presets are configured");
  const effectiveBaseUrl = baseUrl || preset.baseUrl || "";

  async function fetchModels() {
    setLoadingModels(true);
    setModelError("");
    try {
      const result = await api.models({ provider, baseUrl: effectiveBaseUrl });
      setModels(result.models);
      const [firstModel] = result.models;
      if (!model && firstModel) setModel(firstModel);
    } catch (e) {
      setModelError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingModels(false);
    }
  }
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [selected, setSelected] = useState<string[]>(state.config.emails);
  const [repoCount, setRepoCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const rootList = roots
    .split("\n")
    .map((r) => r.trim())
    .filter(Boolean);

  async function scanIdentities() {
    setBusy(true);
    setError("");
    try {
      const result = await api.identities(rootList, depth);
      setIdentities(result.identities);
      setRepoCount(result.repos.length);
      if (!selected.length) {
        // Pre-select the addresses git itself is configured with - almost always right.
        setSelected(result.identities.filter((i) => i.isGitConfig).map((i) => i.email));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    try {
      await api.saveConfig({
        roots: rootList,
        scanDepth: depth,
        emails: selected,
        language,
        reportStyle: style,
        provider,
        model,
        baseUrl,
      });
      await onSaved();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>1. Where are your repositories?</h2>
      <p className="hint">One folder per line. Subfolders are scanned {depth} level(s) deep.</p>
      <textarea
        rows={4}
        value={roots}
        onChange={(e) => setRoots(e.target.value)}
        spellCheck={false}
      />
      <div className="chips">
        {state.suggestedRoots.map((root) => (
          <button
            type="button"
            key={root}
            className="chip"
            onClick={() =>
              setRoots((current) =>
                current.includes(root) ? current : `${current}\n${root}`.trim(),
              )
            }
          >
            + {root}
          </button>
        ))}
      </div>
      <label className="inline">
        Scan depth
        <input
          type="number"
          min={1}
          max={4}
          value={depth}
          onChange={(e) => setDepth(Number(e.target.value))}
        />
      </label>

      <button
        type="button"
        className="primary"
        onClick={scanIdentities}
        disabled={busy || !rootList.length}
      >
        {busy ? "Scanning…" : "Scan for repositories"}
      </button>
      {error && <p className="error">{error}</p>}

      {identities.length > 0 && (
        <>
          <h2>2. Which of these is you?</h2>
          <p className="hint">
            Found {repoCount} repositories. Commits are matched on <strong>email</strong>, never on
            name — the same person often commits under several display names, and matching on name
            silently drops that work from the report.
          </p>
          <ul className="identities">
            {identities.map((identity) => (
              <li key={identity.email}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.includes(identity.email)}
                    onChange={(e) =>
                      setSelected((current) =>
                        e.target.checked
                          ? [...current, identity.email]
                          : current.filter((x) => x !== identity.email),
                      )
                    }
                  />
                  <span className="email">{identity.email}</span>
                  {identity.isGitConfig && <span className="tag">git config</span>}
                  <span className="meta">
                    {identity.commits} commits
                    {identity.names.length > 0 && ` · ${identity.names.join(", ")}`}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}

      <h2>3. Model provider</h2>
      <p className="hint">
        Any provider works. Most speak the OpenAI chat format, so the list below is just presets —
        the key is read from an environment variable and never written to the config file.
      </p>
      <div className="chips">
        {PROVIDER_PRESETS.map((p) => (
          <button
            type="button"
            key={p.id}
            className={`chip ${provider === p.id ? "active" : ""}`}
            onClick={() => {
              setProvider(p.id);
              setModels([]);
              setModel("");
              setBaseUrl("");
              setModelError("");
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
      {preset.note && <p className="hint">{preset.note}</p>}

      <label className="block">
        Base URL
        <input
          type="text"
          className="wide"
          value={effectiveBaseUrl}
          placeholder="https://your-gateway.example.com/v1"
          disabled={preset.kind === "anthropic"}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </label>
      <p className="hint">
        Reads the key from <code>{preset.apiKeyEnv}</code>
        {preset.docsUrl && (
          <>
            {" · "}
            <a href={preset.docsUrl} target="_blank" rel="noreferrer">
              get a key
            </a>
          </>
        )}
      </p>

      <label className="block">
        Model
        <div className="row">
          {models.length > 0 ? (
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              className="wide"
              value={model}
              placeholder="model name"
              onChange={(e) => setModel(e.target.value)}
            />
          )}
          <button type="button" className="ghost" onClick={fetchModels} disabled={loadingModels}>
            {loadingModels ? "Loading…" : "Fetch available models"}
          </button>
        </div>
      </label>
      {modelError && <p className="error">{modelError}</p>}

      <h2>4. Report options</h2>
      <label className="inline">
        Language
        <select
          value={language}
          onChange={(e) => setLanguage(e.target.value as Config["language"])}
        >
          <option value="en">English</option>
          <option value="id">Bahasa Indonesia</option>
        </select>
      </label>
      <label className="block">
        Extra instructions <span className="hint">(optional — tone, audience, format)</span>
        <textarea
          rows={3}
          value={style}
          placeholder="e.g. Written for a non-technical manager. Keep it under 200 words."
          onChange={(e) => setStyle(e.target.value)}
        />
      </label>

      <button
        type="button"
        className="primary"
        onClick={save}
        disabled={busy || !selected.length || !rootList.length}
      >
        Save settings
      </button>
    </section>
  );
}

function Report({ config, hasApiKey }: { config: Config; hasApiKey: boolean }) {
  const lastWeek = presets["Last week"];
  if (!lastWeek) throw new Error("Missing Last week date preset");
  const [preset, setPreset] = useState("Last week");
  const [range, setRange] = useState<Range>(lastWeek());
  const [scans, setScans] = useState<RepoScan[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [report, setReport] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [digest, setDigest] = useState<string | null>(null);
  const [tokens, setTokens] = useState<number | null>(null);
  const [running, setRunning] = useState(false);

  const scan = useCallback(async (next: Range) => {
    setScanning(true);
    setScans(null);
    setDigest(null);
    setError("");
    try {
      const result = await api.scan(next.since, next.until);
      setScans(result);
      setChosen(result.filter((r) => r.mine > 0).map((r) => r.path));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setScanning(false);
    }
  }, []);

  // This is intentionally mount-only: range changes are scanned explicitly by applyPreset.
  // biome-ignore lint/correctness/useExhaustiveDependencies: avoid duplicate scans when a preset changes
  useEffect(() => {
    void scan(range);
  }, []);

  function applyPreset(name: string) {
    const selectedPreset = presets[name];
    if (!selectedPreset) return;
    const next = selectedPreset();
    setPreset(name);
    setRange(next);
    void scan(next);
  }

  async function loadPreview() {
    const result = await api.preview(chosen, range.since, range.until);
    setDigest(result.digest);
    setTokens(result.estimatedTokens);
  }

  async function generate() {
    setRunning(true);
    setReport("");
    setError("");
    try {
      await streamReport(chosen, range.since, range.until, {
        onProgress: (repo) => setStatus(repo ? `Reading ${repo}…` : "Writing report…"),
        onText: (text) => setReport((current) => current + text),
        onError: (message) => setError(message),
        onDone: () => setStatus(""),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
      setStatus("");
    }
  }

  const warnings = scans?.filter((s) => s.identityWarning) ?? [];
  const totalCommits =
    scans?.filter((s) => chosen.includes(s.path)).reduce((n, s) => n + s.mine, 0) ?? 0;

  return (
    <section className="grid">
      <div className="panel">
        <h2>Period</h2>
        <div className="chips">
          {Object.keys(presets).map((name) => (
            <button
              type="button"
              key={name}
              className={`chip ${preset === name ? "active" : ""}`}
              onClick={() => applyPreset(name)}
            >
              {name}
            </button>
          ))}
        </div>
        <div className="row">
          <input
            type="date"
            value={range.since}
            onChange={(e) => setRange({ ...range, since: e.target.value })}
          />
          <input
            type="date"
            value={range.until}
            onChange={(e) => setRange({ ...range, until: e.target.value })}
          />
          <button type="button" className="ghost" onClick={() => void scan(range)}>
            Rescan
          </button>
        </div>

        <h2>Repositories</h2>
        {scanning && <p className="hint">Scanning…</p>}
        {warnings.length > 0 && (
          <div className="banner warn">
            <strong>Possible missing identity.</strong> These repos had activity in this period but
            none of it matched your emails: {warnings.map((w) => w.name).join(", ")}. If you commit
            there under another address, add it in Settings.
          </div>
        )}
        <ul className="repos">
          {scans
            ?.filter((s) => s.total > 0)
            .map((s) => (
              <li key={s.path} className={s.mine === 0 ? "dim" : ""}>
                <label>
                  <input
                    type="checkbox"
                    checked={chosen.includes(s.path)}
                    disabled={s.mine === 0}
                    onChange={(e) =>
                      setChosen((current) =>
                        e.target.checked
                          ? [...current, s.path]
                          : current.filter((p) => p !== s.path),
                      )
                    }
                  />
                  <span className="name">{s.name}</span>
                  <span className="meta">
                    {s.mine} yours / {s.total} total
                  </span>
                  {s.identityWarning && <span className="tag warn">check identity</span>}
                </label>
              </li>
            ))}
        </ul>
        {scans?.every((s) => s.total === 0) && (
          <p className="hint">No commits found anywhere in this period.</p>
        )}

        <div className="actions">
          <button
            type="button"
            className="primary"
            onClick={generate}
            disabled={running || !chosen.length || !hasApiKey}
          >
            {running ? status || "Working…" : `Generate report (${totalCommits} commits)`}
          </button>
          <button type="button" className="ghost" onClick={loadPreview} disabled={!chosen.length}>
            Preview what gets sent
          </button>
        </div>
        <p className="hint">
          {config.language === "id" ? "Bahasa Indonesia" : "English"} ·{" "}
          {PROVIDER_PRESETS.find((p) => p.id === config.provider)?.label ?? config.provider} ·{" "}
          {config.model || "no model selected"}
        </p>
      </div>

      <div className="panel output">
        {error && <div className="banner error">{error}</div>}

        {digest !== null && (
          <details open className="digest">
            <summary>
              Exactly what is sent to the API — {tokens?.toLocaleString()} tokens estimated
            </summary>
            <p className="hint">
              Commit subjects, changed file paths, and truncated diffs for vague commits only. Paths
              matching your exclude list are stripped.
            </p>
            <pre>{digest}</pre>
          </details>
        )}

        {report ? (
          <>
            <div className="output-head">
              <h2>Report</h2>
              <div>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void navigator.clipboard.writeText(report)}
                >
                  Copy Markdown
                </button>
              </div>
            </div>
            <Markdown text={report} />
          </>
        ) : (
          !running && <p className="placeholder">Pick a period and generate a report.</p>
        )}
        {running && !report && <p className="hint">{status}</p>}
      </div>
    </section>
  );
}
