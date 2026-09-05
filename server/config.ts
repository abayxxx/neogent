import { chmod, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { AUTOMATION_POLICY_DEFAULTS, type RepositoryMapping } from "../shared/contracts.ts";
import { DEFAULT_EXCLUDE_PATHS, type PersistedConfig } from "../shared/types.ts";
import { configFileSchema, configUpdateSchema, legacyConfigFileSchema } from "./request-schemas.ts";

export const CONFIG_VERSION = 2 as const;
export const DEFAULT_JQL =
  "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
export const CONFIG_PATH =
  process.env.NEOGENT_CONFIG_PATH || path.join(process.cwd(), "neogent.config.json");

export const DEFAULT_CONFIG: PersistedConfig = {
  version: CONFIG_VERSION,
  roots: [],
  emails: [],
  provider: "anthropic",
  model: "",
  baseUrl: "",
  excludeRepos: [],
  excludePaths: [...DEFAULT_EXCLUDE_PATHS],
  language: "en",
  scanDepth: 2,
  allBranches: true,
  reportStyle: "",
  jira: { baseUrl: "", jql: DEFAULT_JQL },
  bitbucket: { baseUrl: "https://api.bitbucket.org/2.0", workspace: "" },
  mappings: [],
  automation: { ...AUTOMATION_POLICY_DEFAULTS },
  agentBackend: { kind: "codex-cli", executable: "codex" },
};

export class ConfigValidationError extends Error {
  readonly publicMessage = "Invalid configuration.";

  constructor() {
    super("Configuration failed validation.");
    this.name = "ConfigValidationError";
  }
}

/** Plausible places to look for repos, offered on first run. */
export function suggestedRoots(): string[] {
  const home = homedir();
  return ["Dev", "dev", "Projects", "projects", "src", "code", "workspace", "repos"].map(
    (directory) => path.join(home, directory),
  );
}

export async function loadConfig(): Promise<PersistedConfig> {
  try {
    const contents = await readFile(CONFIG_PATH, "utf8");
    await chmod(CONFIG_PATH, 0o600);
    const parsed: unknown = JSON.parse(contents);
    const current = configFileSchema.safeParse(parsed);
    if (current.success) return normalizeConfig(current.data);

    const legacy = legacyConfigFileSchema.safeParse(parsed);
    return legacy.success ? migrateLegacyConfig(legacy.data) : cloneDefaultConfig();
  } catch {
    return cloneDefaultConfig();
  }
}

export async function saveConfig(incoming: unknown): Promise<PersistedConfig> {
  const parsed = configUpdateSchema.safeParse(incoming);
  if (!parsed.success) throw new ConfigValidationError();

  const current = await loadConfig();
  const update = parsed.data;
  const candidate: PersistedConfig = {
    version: CONFIG_VERSION,
    roots: update.roots ?? current.roots,
    emails: update.emails ?? current.emails,
    provider: update.provider ?? current.provider,
    model: update.model ?? current.model,
    baseUrl: update.baseUrl ?? current.baseUrl,
    excludeRepos: update.excludeRepos ?? current.excludeRepos,
    excludePaths: update.excludePaths ?? current.excludePaths,
    language: update.language ?? current.language,
    scanDepth: update.scanDepth ?? current.scanDepth,
    allBranches: update.allBranches ?? current.allBranches,
    reportStyle: update.reportStyle ?? current.reportStyle,
    jira: update.jira ?? current.jira,
    bitbucket: update.bitbucket ?? current.bitbucket,
    mappings: update.mappings ?? current.mappings,
    automation: update.automation ?? current.automation,
    agentBackend: update.agentBackend ?? current.agentBackend,
  };
  const normalized = normalizeConfig(candidate);
  await writeFile(CONFIG_PATH, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  await chmod(CONFIG_PATH, 0o600);
  return normalized;
}

function migrateLegacyConfig(legacy: typeof legacyConfigFileSchema._output): PersistedConfig {
  return normalizeConfig({
    version: CONFIG_VERSION,
    roots: legacy.roots ?? DEFAULT_CONFIG.roots,
    emails: legacy.emails ?? DEFAULT_CONFIG.emails,
    provider: legacy.provider ?? DEFAULT_CONFIG.provider,
    model: legacy.model ?? DEFAULT_CONFIG.model,
    baseUrl: legacy.baseUrl ?? DEFAULT_CONFIG.baseUrl,
    excludeRepos: legacy.excludeRepos ?? DEFAULT_CONFIG.excludeRepos,
    excludePaths: legacy.excludePaths ?? DEFAULT_CONFIG.excludePaths,
    language: legacy.language ?? DEFAULT_CONFIG.language,
    scanDepth: legacy.scanDepth ?? DEFAULT_CONFIG.scanDepth,
    allBranches: legacy.allBranches ?? DEFAULT_CONFIG.allBranches,
    reportStyle: legacy.reportStyle ?? DEFAULT_CONFIG.reportStyle,
    jira: DEFAULT_CONFIG.jira,
    bitbucket: DEFAULT_CONFIG.bitbucket,
    mappings: DEFAULT_CONFIG.mappings,
    automation: DEFAULT_CONFIG.automation,
    agentBackend: DEFAULT_CONFIG.agentBackend,
  });
}

function normalizeConfig(config: PersistedConfig): PersistedConfig {
  const mappings = normalizeMappings(config.mappings);
  assertUniqueMappings(mappings);
  return {
    version: CONFIG_VERSION,
    roots: dedupe(config.roots.map((root) => root.trim())),
    emails: dedupe(config.emails.map((email) => email.trim().toLowerCase())),
    provider: config.provider,
    model: config.model.trim(),
    baseUrl: config.provider === "custom" ? config.baseUrl.replace(/\/+$/, "") : "",
    excludeRepos: dedupe(config.excludeRepos.map((repository) => repository.trim())),
    excludePaths: dedupe(config.excludePaths.map((excludedPath) => excludedPath.trim())),
    language: config.language,
    scanDepth: Math.min(Math.max(config.scanDepth, 1), 4),
    allBranches: config.allBranches,
    reportStyle: config.reportStyle,
    jira: {
      baseUrl: config.jira.baseUrl.replace(/\/+$/, ""),
      jql: config.jira.jql.trim(),
    },
    bitbucket: {
      baseUrl: config.bitbucket.baseUrl.replace(/\/+$/, ""),
      workspace: config.bitbucket.workspace.trim().toLowerCase(),
    },
    mappings,
    automation: {
      autoCommit: config.automation.autoCommit,
      autoPush: config.automation.autoPush,
      autoCreatePullRequest: config.automation.autoCreatePullRequest,
      autoCommentJira: config.automation.autoCommentJira,
      autoTransitionJira: config.automation.autoTransitionJira,
    },
    agentBackend: normalizeAgentBackend(config.agentBackend),
  };
}

function normalizeAgentBackend(
  backend: PersistedConfig["agentBackend"],
): PersistedConfig["agentBackend"] {
  if (backend.kind === "direct-api") {
    return { kind: "direct-api", provider: backend.provider };
  }
  return { kind: backend.kind, executable: backend.executable.trim() };
}

function normalizeMappings(mappings: readonly RepositoryMapping[]): readonly RepositoryMapping[] {
  const normalized = mappings.map((mapping) => ({
    jiraProjectKey: mapping.jiraProjectKey.trim().toUpperCase(),
    ...(mapping.jiraComponent ? { jiraComponent: mapping.jiraComponent.trim().toLowerCase() } : {}),
    localRepository: mapping.localRepository.trim(),
    bitbucketWorkspace: mapping.bitbucketWorkspace.trim().toLowerCase(),
    bitbucketRepository: mapping.bitbucketRepository.trim().toLowerCase(),
  }));
  const byValue = new Map<string, RepositoryMapping>();
  for (const mapping of normalized) byValue.set(JSON.stringify(mapping), mapping);
  return [...byValue.values()];
}

function assertUniqueMappings(mappings: readonly RepositoryMapping[]): void {
  const targets = new Map<string, string>();
  const projectModes = new Map<string, "project" | "component">();
  for (const mapping of mappings) {
    const mode = mapping.jiraComponent === undefined ? "project" : "component";
    const existingMode = projectModes.get(mapping.jiraProjectKey);
    if (existingMode !== undefined && existingMode !== mode) throw new ConfigValidationError();
    projectModes.set(mapping.jiraProjectKey, mode);
    const key = `${mapping.jiraProjectKey}:${mapping.jiraComponent ?? ""}`;
    const target = [
      mapping.localRepository,
      mapping.bitbucketWorkspace,
      mapping.bitbucketRepository,
    ].join(":");
    const existing = targets.get(key);
    if (existing !== undefined && existing !== target) throw new ConfigValidationError();
    targets.set(key, target);
  }
}

function cloneDefaultConfig(): PersistedConfig {
  return normalizeConfig(DEFAULT_CONFIG);
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
