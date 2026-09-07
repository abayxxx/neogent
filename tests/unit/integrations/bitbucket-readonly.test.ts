import { describe, expect, it, vi } from "vitest";
import { createBitbucketReadonlyClientForTesting } from "../../../server/integrations/bitbucket-readonly.ts";

describe("Bitbucket read-only API surface", () => {
  it("contains only repository and pull-request read operations", () => {
    const client = createBitbucketReadonlyClientForTesting(
      { workspace: "acme", environment: validEnvironment },
      { fetch: vi.fn<typeof fetch>(), apiOrigin: "http://127.0.0.1:45678" },
    );

    expect(Object.keys(client).sort()).toEqual([
      "getDiff",
      "getPullRequest",
      "getPullRequestDetail",
      "listComments",
      "listCommitStatuses",
      "listCommits",
      "listDiffstat",
      "listPullRequests",
      "listRepositories",
    ]);
    for (const name of ["approve", "comment", "decline", "merge", "update", "delete"]) {
      expect(name in client).toBe(false);
    }
  });

  it("rejects missing fixed credentials before making a request", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = createBitbucketReadonlyClientForTesting(
      { workspace: "acme", environment: {} },
      { fetch: fetchMock, apiOrigin: "http://127.0.0.1:45678" },
    );

    await expect(client.listRepositories()).rejects.toThrow(
      "Bitbucket credentials are unavailable.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("runtime-validates PR state before URL construction", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = createBitbucketReadonlyClientForTesting(
      { workspace: "acme", environment: validEnvironment },
      { fetch: fetchMock, apiOrigin: "http://127.0.0.1:45678" },
    );

    await expect(
      Reflect.apply(client.listPullRequests, client, ["widget", "OPEN&pagelen=100"]),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const validEnvironment = {
  BITBUCKET_USERNAME: "robot@example.test",
  BITBUCKET_APP_PASSWORD: "test-app-password",
};
