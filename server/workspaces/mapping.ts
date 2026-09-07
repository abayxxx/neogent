import { createHash } from "node:crypto";
import type { WorkspaceRepositoryMapping } from "./types.ts";
import { WorkspaceError } from "./types.ts";

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

export function resolveRepositoryMapping(
  projectKey: string,
  components: readonly string[],
  mappings: readonly WorkspaceRepositoryMapping[],
): WorkspaceRepositoryMapping {
  const project = normalized(projectKey);
  const projectMappings = mappings.filter(
    (mapping) => normalized(mapping.jiraProjectKey) === project,
  );
  const issueComponents = new Set(components.map(normalized));
  const componentMatches = projectMappings.filter(
    (mapping) =>
      mapping.jiraComponent !== undefined && issueComponents.has(normalized(mapping.jiraComponent)),
  );

  if (componentMatches.length > 1) {
    throw new WorkspaceError(
      "ambiguous_mapping",
      "The issue matches more than one component-specific repository mapping.",
    );
  }
  if (componentMatches.length === 1) return componentMatches[0];

  const defaults = projectMappings.filter((mapping) => mapping.jiraComponent === undefined);
  if (defaults.length > 1) {
    throw new WorkspaceError(
      "ambiguous_mapping",
      "The Jira project has more than one default repository mapping.",
    );
  }
  if (defaults.length === 1) return defaults[0];
  throw new WorkspaceError("unmapped_issue", "No explicit repository mapping matches this issue.");
}

export function makeIssueBranchName(issueKey: string): string {
  const safe = issueKey
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  const digest = createHash("sha256").update(issueKey).digest("hex").slice(0, 12);
  return `neogent/${safe || "issue"}-${digest}`;
}
