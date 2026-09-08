import { z } from "zod";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const nonEmptyString = z.string().trim().min(1);
const providerId = z.enum([
  "anthropic",
  "openai",
  "openrouter",
  "gemini",
  "groq",
  "deepseek",
  "ollama",
  "custom",
]);
const providerBaseUrl = z
  .string()
  .refine(isSafeProviderUrl, "Provider URL must use HTTPS or loopback HTTP.");
const cloudBaseUrl = z.string().trim().refine(isSafeCloudUrl, "Cloud service URL must use HTTPS.");
const optionalCloudBaseUrl = z.union([z.literal(""), cloudBaseUrl]);
const repositoryMappingSchema = z
  .object({
    jiraProjectKey: nonEmptyString.regex(/^[A-Za-z][A-Za-z0-9_]*$/),
    jiraComponent: nonEmptyString.optional(),
    localRepository: nonEmptyString,
    bitbucketWorkspace: nonEmptyString,
    bitbucketRepository: nonEmptyString,
  })
  .strict();
const automationPolicySchema = z
  .object({
    autoCommit: z.boolean(),
    autoPush: z.boolean(),
    autoCreatePullRequest: z.boolean(),
    autoCommentJira: z.boolean(),
    autoTransitionJira: z.boolean(),
  })
  .strict();
const agentBackendSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("codex-cli"), executable: nonEmptyString }).strict(),
  z.object({ kind: z.literal("claude-code"), executable: nonEmptyString }).strict(),
  z.object({ kind: z.literal("direct-api"), provider: providerId }).strict(),
]);
const jiraSettingsSchema = z
  .object({ baseUrl: optionalCloudBaseUrl, jql: nonEmptyString })
  .strict();
const bitbucketSettingsSchema = z
  .object({ baseUrl: cloudBaseUrl, workspace: z.string().trim() })
  .strict();

const existingConfigFields = {
  roots: z.array(z.string()),
  emails: z.array(z.string()),
  provider: providerId,
  model: z.string(),
  baseUrl: providerBaseUrl,
  excludeRepos: z.array(z.string()),
  excludePaths: z.array(z.string()),
  language: z.enum(["id", "en"]),
  scanDepth: z.number().int().min(1).max(4),
  allBranches: z.boolean(),
  reportStyle: z.string(),
};

export const modelsRequestSchema = z
  .object({
    provider: providerId,
    baseUrl: providerBaseUrl.optional(),
  })
  .strict();

export const configRequestSchema = z
  .object({
    roots: z.array(nonEmptyString).optional(),
    emails: z.array(z.string().trim().email()).optional(),
    provider: providerId.optional(),
    model: z.string().optional(),
    baseUrl: providerBaseUrl.optional(),
    excludeRepos: z.array(nonEmptyString).optional(),
    excludePaths: z.array(nonEmptyString).optional(),
    language: z.enum(["id", "en"]).optional(),
    scanDepth: z.number().int().min(1).max(4).optional(),
    allBranches: z.boolean().optional(),
    reportStyle: z.string().optional(),
    jira: jiraSettingsSchema.optional(),
    bitbucket: bitbucketSettingsSchema.optional(),
    mappings: z.array(repositoryMappingSchema).optional(),
    automation: automationPolicySchema.optional(),
    agentBackend: agentBackendSchema.optional(),
  })
  .strict();

export const configFileSchema = z
  .object({
    version: z.literal(2),
    ...existingConfigFields,
    jira: jiraSettingsSchema,
    bitbucket: bitbucketSettingsSchema,
    mappings: z.array(repositoryMappingSchema),
    automation: automationPolicySchema,
    agentBackend: agentBackendSchema,
  })
  .strict();

/** Strict input accepted by saveConfig; scan depth is normalized after parsing. */
export const configUpdateSchema = z
  .object({
    roots: z.array(z.string()).optional(),
    emails: z.array(z.string()).optional(),
    provider: providerId.optional(),
    model: z.string().optional(),
    baseUrl: providerBaseUrl.optional(),
    excludeRepos: z.array(z.string()).optional(),
    excludePaths: z.array(z.string()).optional(),
    language: z.enum(["id", "en"]).optional(),
    scanDepth: z.number().int().optional(),
    allBranches: z.boolean().optional(),
    reportStyle: z.string().optional(),
    jira: jiraSettingsSchema.optional(),
    bitbucket: bitbucketSettingsSchema.optional(),
    mappings: z.array(repositoryMappingSchema).optional(),
    automation: automationPolicySchema.optional(),
    agentBackend: agentBackendSchema.optional(),
  })
  .strict();

/** Known pre-version config. apiKeyEnv is explicitly discarded during migration. */
export const legacyConfigFileSchema = z
  .object({
    roots: z.array(z.string()).optional(),
    emails: z.array(z.string()).optional(),
    provider: providerId.optional(),
    model: z.string().optional(),
    baseUrl: providerBaseUrl.optional(),
    apiKeyEnv: z.unknown().optional(),
    excludeRepos: z.array(z.string()).optional(),
    excludePaths: z.array(z.string()).optional(),
    language: z.enum(["id", "en"]).optional(),
    scanDepth: z.number().int().optional(),
    allBranches: z.boolean().optional(),
    reportStyle: z.string().optional(),
  })
  .strict();

export const identitiesRequestSchema = z
  .object({ roots: z.array(nonEmptyString), scanDepth: z.number().int().min(1).max(4) })
  .strict();

export const rangeRequestSchema = z.object({ since: date, until: date }).strict();

export const reposRangeRequestSchema = z
  .object({ repos: z.array(nonEmptyString), since: date, until: date })
  .strict();

export const emptyRequestSchema = z.object({}).strict();
export const executeIssueRequestSchema = z
  .object({ issueKey: nonEmptyString.max(128), requestId: nonEmptyString.max(256).optional() })
  .strict();
export const approvalDecisionRequestSchema = z
  .object({ decision: z.enum(["approve", "reject"]) })
  .strict();
export const protectedActionRequestSchema = z
  .object({
    approvalId: nonEmptyString.max(256),
    action: z.enum(["commit", "push", "create_pull_request", "comment_jira", "transition_jira"]),
    target: nonEmptyString.max(2_048),
    payload: z.unknown(),
    worktreeHead: nonEmptyString.max(256),
  })
  .strict();
export const pullRequestRequestSchema = z
  .object({
    repository: nonEmptyString.max(256),
    pullRequestId: z.number().int().positive(),
  })
  .strict();

function isSafeProviderUrl(value: string): boolean {
  if (value === "") return true;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

function isSafeCloudUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}
