import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  makeIssueBranchName,
  resolveRepositoryMapping,
  WorkspaceError,
} from "../../../server/workspaces/index.ts";

const mappings = [
  {
    jiraProjectKey: "APP",
    localRepository: "/repos/app",
    bitbucketWorkspace: "acme",
    bitbucketRepository: "app",
  },
  {
    jiraProjectKey: "APP",
    jiraComponent: "Web UI",
    localRepository: "/repos/web",
    bitbucketWorkspace: "acme",
    bitbucketRepository: "web",
  },
] as const;

describe("resolveRepositoryMapping", () => {
  it("prefers the one explicit component mapping", () => {
    expect(resolveRepositoryMapping("app", ["Other", "web ui"], mappings)).toEqual(mappings[1]);
  });

  it("uses the unique project default when no component mapping matches", () => {
    expect(resolveRepositoryMapping("APP", ["API"], mappings)).toEqual(mappings[0]);
  });

  it.each([
    ["unmapped", "NONE", [], mappings],
    [
      "ambiguous component",
      "APP",
      ["api", "web"],
      [
        { ...mappings[1], jiraComponent: "api" },
        { ...mappings[1], jiraComponent: "web" },
      ],
    ],
    ["ambiguous default", "APP", [], [mappings[0], { ...mappings[0], localRepository: "/other" }]],
  ])("rejects %s mappings", (_name, project, components, configured) => {
    expect(() => resolveRepositoryMapping(project, components, configured)).toThrow(WorkspaceError);
  });
});

describe("makeIssueBranchName", () => {
  it("is deterministic, safe, and collision resistant for hostile keys", () => {
    const key = "APP/7; touch /tmp/pwned $(oops)";
    const expectedHash = createHash("sha256").update(key).digest("hex").slice(0, 12);
    const branch = makeIssueBranchName(key);

    expect(branch).toBe(`neogent/app-7-touch-tmp-pwned-oops-${expectedHash}`);
    expect(branch).toMatch(/^neogent\/[a-z0-9][a-z0-9-]*-[a-f0-9]{12}$/);
    expect(makeIssueBranchName(key)).toBe(branch);
    expect(makeIssueBranchName("APP-7")).not.toBe(branch);
  });
});
