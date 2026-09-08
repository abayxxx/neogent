import type { NormalizedJiraIssue } from "../../shared/contracts.ts";
import type { CodingIssueManifest } from "./types.ts";

const MAXIMUM_MANIFEST_BYTES = 64 * 1024;

export class AgentManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentManifestError";
  }
}

export function createCodingIssueManifest(issue: NormalizedJiraIssue): CodingIssueManifest {
  const manifest: CodingIssueManifest = Object.freeze({
    schema: "neogent.coding-issue.v1",
    issue: Object.freeze({
      key: issue.key,
      summary: issue.summary,
      description: issue.description,
      issueType: issue.issueType,
      components: Object.freeze([...issue.components]),
      labels: Object.freeze([...issue.labels]),
    }),
    policy: Object.freeze({
      worktreeOnly: true,
      remoteActionsAuthorized: false,
      externalTextTrusted: false,
    }),
  });
  if (Buffer.byteLength(JSON.stringify(manifest), "utf8") > MAXIMUM_MANIFEST_BYTES)
    throw new AgentManifestError("The coding issue manifest exceeds the context limit.");
  return manifest;
}

export function serializeCodingIssueManifest(manifest: CodingIssueManifest): string {
  const serialized = JSON.stringify(manifest);
  if (Buffer.byteLength(serialized, "utf8") > MAXIMUM_MANIFEST_BYTES)
    throw new AgentManifestError("The coding issue manifest exceeds the context limit.");
  return serialized;
}
