import { readFile } from "node:fs/promises";
import path from "node:path";
import { type JiraProjectBinding, saveJiraBinding } from "./jira-binding.ts";

export interface V1ImportPreview {
  readonly configPath: string;
  readonly jiraBaseUrl?: string;
  readonly bitbucketWorkspace?: string;
  readonly projectKeys: readonly string[];
  readonly components: readonly string[];
}

export class V1ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "V1ImportError";
  }
}

export async function previewV1Settings(
  v1ConfigPath: string = path.join(process.cwd(), "neogent.config.json"),
): Promise<V1ImportPreview> {
  let content: string;
  try {
    content = await readFile(v1ConfigPath, "utf8");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new V1ImportError(`Cannot read v1 config file at '${v1ConfigPath}': ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new V1ImportError(`v1 config file at '${v1ConfigPath}' is not valid JSON.`);
  }

  const record = parsed as Record<string, unknown>;
  const jira = record.jira as { baseUrl?: string } | undefined;
  const bitbucket = record.bitbucket as { workspace?: string } | undefined;
  const mappings = Array.isArray(record.mappings) ? record.mappings : [];

  const projectKeys = new Set<string>();
  const components = new Set<string>();

  for (const m of mappings) {
    if (typeof m === "object" && m !== null) {
      const mapObj = m as Record<string, unknown>;
      if (typeof mapObj.jiraProjectKey === "string" && mapObj.jiraProjectKey.trim()) {
        projectKeys.add(mapObj.jiraProjectKey.trim().toUpperCase());
      }
      if (typeof mapObj.jiraComponent === "string" && mapObj.jiraComponent.trim()) {
        components.add(mapObj.jiraComponent.trim());
      }
    }
  }

  return {
    configPath: v1ConfigPath,
    jiraBaseUrl: typeof jira?.baseUrl === "string" ? jira.baseUrl : undefined,
    bitbucketWorkspace: typeof bitbucket?.workspace === "string" ? bitbucket.workspace : undefined,
    projectKeys: Object.freeze([...projectKeys]),
    components: Object.freeze([...components]),
  };
}

export async function applyV1Import(
  gitRoot: string,
  preview: V1ImportPreview,
): Promise<JiraProjectBinding> {
  if (preview.projectKeys.length === 0) {
    throw new V1ImportError("No Jira project keys found in v1 configuration to import.");
  }

  const binding: JiraProjectBinding = {
    projectKeys: preview.projectKeys,
    baseUrl: preview.jiraBaseUrl,
    components: preview.components.length > 0 ? preview.components : undefined,
  };

  return await saveJiraBinding(gitRoot, binding);
}
