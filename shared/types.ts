import type {
  AgentBackend,
  AutomationPolicy,
  BitbucketConnectionSettings,
  JiraConnectionSettings,
  RepositoryMapping,
} from "./contracts.ts";

export type ProviderKind = "anthropic" | "openai-compatible";

export type {
  ActionApproval,
  ActionExecutionRecord,
  ActionExecutionStatus,
  ActionType,
  AgentBackend,
  AgentBackendStatus,
  AgentExecutionRecord,
  AuditEvent,
  AutomationPolicy,
  BitbucketConnectionSettings,
  ClassificationKind,
  IssueClassification,
  JiraConnectionSettings,
  JobOutcome,
  JobState,
  JobStateTransition,
  NormalizedBitbucketPullRequest,
  NormalizedJiraIssue,
  RedactedConnectionStatus,
  RedactedJobDto,
  RepositoryMapping,
  RunnerResultStatus,
  WorkspaceRecoveryInstructions,
} from "./contracts.ts";

export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  /** OpenAI-compatible base URL, ending before /chat/completions. */
  baseUrl?: string;
  /** Environment variable holding the key. Keys never live in the config file. */
  apiKeyEnv: string;
  /** Where the user finds a key and the list of model names. */
  docsUrl: string;
  note?: string;
}

/**
 * Most providers speak the OpenAI chat-completions dialect, so one adapter
 * covers all of them - only the base URL and the key differ.
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    docsUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "openai",
    label: "OpenAI",
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    docsUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    docsUrl: "https://openrouter.ai/keys",
    note: "One key, hundreds of models from every vendor.",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    kind: "openai-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnv: "GEMINI_API_KEY",
    docsUrl: "https://aistudio.google.com/apikey",
    note: "Uses Gemini's OpenAI-compatible endpoint.",
  },
  {
    id: "groq",
    label: "Groq",
    kind: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    docsUrl: "https://console.groq.com/keys",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    docsUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    kind: "openai-compatible",
    baseUrl: "http://localhost:11434/v1",
    apiKeyEnv: "OLLAMA_API_KEY",
    docsUrl: "https://ollama.com/search",
    note: "Runs on your machine - no key needed, and no code leaves it.",
  },
  {
    id: "custom",
    label: "Custom (OpenAI-compatible)",
    kind: "openai-compatible",
    apiKeyEnv: "LLM_API_KEY",
    docsUrl: "",
    note: "Any endpoint speaking /chat/completions - LM Studio, vLLM, a gateway.",
  },
];

export interface Config {
  /** Directories scanned for git repositories (up to `scanDepth` levels deep). */
  roots: string[];
  /**
   * Your git author emails. Commits are matched on email, never on name -
   * one person routinely has several display names for the same address.
   */
  emails: string[];
  /** Preset id from PROVIDER_PRESETS. */
  provider: string;
  /** Model name, as the provider spells it. Fetched live, never hardcoded. */
  model: string;
  /** Overrides the preset's base URL - required for `custom`. */
  baseUrl: string;
  /** Repo names to always skip. */
  excludeRepos: string[];
  /** Glob-ish path fragments whose diffs are never sent to the API. */
  excludePaths: string[];
  /** Output language of the generated report. */
  language: "id" | "en";
  scanDepth: number;
  /**
   * Read every branch in the repository instead of only the checked-out one.
   * A repo folder holds all branches; limiting to HEAD hides work that lives
   * on feature branches, which is often a third of it.
   */
  allBranches: boolean;
  /** Extra instructions appended to the report prompt (tone, audience, format). */
  reportStyle: string;
}

/** The complete versioned document returned by the configuration boundary. */
export interface PersistedConfig extends Config {
  readonly version: 2;
  readonly jira: JiraConnectionSettings;
  readonly bitbucket: BitbucketConnectionSettings;
  readonly mappings: readonly RepositoryMapping[];
  readonly automation: AutomationPolicy;
  readonly agentBackend: AgentBackend;
}

export const DEFAULT_EXCLUDE_PATHS = [
  ".env",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "composer.lock",
  "go.sum",
  "Cargo.lock",
  "Gemfile.lock",
  ".min.js",
  ".min.css",
  "dist/",
  "build/",
  "vendor/",
  "node_modules/",
];

/** An email seen in a repo, offered to the user as "is this you?". */
export interface Identity {
  email: string;
  names: string[];
  commits: number;
  /** True when this address is the configured `user.email` of some repo. */
  isGitConfig: boolean;
}

export interface FileChange {
  path: string;
  added: number;
  deleted: number;
}

export interface Commit {
  sha: string;
  date: string;
  subject: string;
  body: string;
  files: FileChange[];
}

/**
 * One unit of work. Commits sharing a normalized subject collapse into a
 * single item, so an amend/force-push streak counts once instead of seven times.
 */
export interface WorkItem {
  subject: string;
  commitCount: number;
  shas: string[];
  firstDate: string;
  lastDate: string;
  files: FileChange[];
  added: number;
  deleted: number;
  /** Subject too vague to summarize on its own - the diff is sent instead. */
  vague: boolean;
  diff?: string;
}

export interface RepoScan {
  name: string;
  path: string;
  /** Commits in range authored by you, merges excluded. */
  mine: number;
  /** Commits in range by everyone, merges excluded. */
  total: number;
  /** Commits dropped as lockfile-only or otherwise empty of signal. */
  noise: number;
  /**
   * Repo was active in range but nothing matched your emails - usually means
   * you commit there under an address that is not in the identity list.
   */
  identityWarning: boolean;
  error?: string;
}

export interface RepoReport {
  name: string;
  items: WorkItem[];
  noise: number;
}

export interface ReportPayload {
  repos: RepoReport[];
  since: string;
  until: string;
  /** Rough input-token estimate, shown before anything is sent. */
  estimatedTokens: number;
}
