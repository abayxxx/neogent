import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  authorizeProtectedAction,
  consumeProtectedActionAuthorization,
  isProtectedActionAuthorized,
  ProtectedActionAuthorizationError,
} from "../../server/integrations/authorization.ts";
import {
  atlassianCredentialEnvironmentSchema,
  bitbucketCommitSchema,
  bitbucketDiffSchema,
  bitbucketPageSchema,
  bitbucketPullRequestDetailSchema,
  bitbucketStatusSchema,
  jiraIssuePageSchema,
  jiraTransitionRequestSchema,
  validationCommandResultSchema,
  workspaceRequestSchema,
} from "../../shared/contracts.ts";
import {
  durableAuthorizationFixture,
  durablyAuthorize,
} from "../support/protected-authorization.ts";

const binding = {
  jobId: "job-1",
  requestId: "request-1",
  action: "comment_jira" as const,
  target: "APP-1",
  payload: { body: "A bounded comment" },
  worktreeHead: "a".repeat(40),
};

describe("Phase 1 external-work contracts", () => {
  it("strictly parses normalized Jira pages and protected write payloads", () => {
    expect(
      jiraIssuePageSchema.parse({
        issues: [
          {
            id: "10001",
            key: "APP-1",
            projectKey: "APP",
            summary: "Repair import",
            description: "Details",
            issueType: "Bug",
            status: "To Do",
            components: ["backend"],
            labels: [],
            updatedAt: "2026-01-02T03:04:05.000Z",
            browseUrl: "https://acme.atlassian.net/browse/APP-1",
          },
        ],
        nextPageToken: "example-page-token",
      }).issues,
    ).toHaveLength(1);
    expect(jiraTransitionRequestSchema.safeParse({ transitionId: "31", extra: true }).success).toBe(
      false,
    );
  });

  it("strictly parses read-only Bitbucket data and rejects mutation-shaped fields", () => {
    expect(
      bitbucketPullRequestDetailSchema.safeParse({
        id: 8,
        title: "Fix import",
        description: "Details",
        state: "OPEN",
        author: "Sam",
        sourceBranch: "fix/app-1",
        destinationBranch: "main",
        repository: { workspace: "acme", slug: "app" },
        links: { html: "https://bitbucket.org/acme/app/pull-requests/8" },
        createdAt: "2026-01-02T03:04:05.000Z",
        updatedAt: "2026-01-02T03:04:05.000Z",
        commits: [],
        comments: [],
        statuses: [],
        diffstat: [],
      }).success,
    ).toBe(true);
    expect(
      bitbucketCommitSchema.safeParse({ hash: "abc", message: "ok", author: "A", date: "bad" })
        .success,
    ).toBe(false);
    expect(
      bitbucketStatusSchema.safeParse({ key: "ci", state: "SUCCESSFUL", url: "not-url" }).success,
    ).toBe(false);
    expect(
      bitbucketStatusSchema.safeParse({
        key: "ci",
        state: "SUCCESSFUL",
        url: "javascript:alert(1)",
      }).success,
    ).toBe(false);
    expect(
      bitbucketStatusSchema.safeParse({
        key: "ci",
        state: "SUCCESSFUL",
        url: "https://ci.example.test/build/1",
      }).success,
    ).toBe(true);
    expect(
      bitbucketDiffSchema.safeParse({ text: "diff", isBinary: false, merge: true }).success,
    ).toBe(false);
    expect(bitbucketPageSchema(z.string()).parse({ values: ["one"] }).values).toEqual(["one"]);
  });

  it("uses fixed credential names and strict workspace/validation boundaries", () => {
    expect(
      atlassianCredentialEnvironmentSchema.parse({
        jiraEmail: "JIRA_EMAIL",
        jiraApiToken: "JIRA_API_TOKEN",
      }),
    ).toEqual({
      jiraEmail: "JIRA_EMAIL",
      jiraApiToken: "JIRA_API_TOKEN",
    });
    expect(
      atlassianCredentialEnvironmentSchema.safeParse({
        jiraEmail: "CUSTOM_SECRET",
        jiraApiToken: "JIRA_API_TOKEN",
      }).success,
    ).toBe(false);
    expect(workspaceRequestSchema.safeParse({ issueKey: "APP-1", mappingKey: "APP" }).success).toBe(
      true,
    );
    expect(
      workspaceRequestSchema.safeParse({ issueKey: "APP-1", mappingKey: "APP", command: "rm" })
        .success,
    ).toBe(false);
    expect(
      validationCommandResultSchema.safeParse({
        name: "lint",
        status: "passed",
        exitCode: 0,
        output: "ok",
        durationMs: 1,
      }).success,
    ).toBe(true);
  });

  it("makes protected action authorization opaque and binding-specific", async () => {
    const authorization = await durablyAuthorize(binding);
    expect(isProtectedActionAuthorized(authorization, binding)).toBe(true);
    expect(isProtectedActionAuthorized(authorization, { ...binding, target: "APP-2" })).toBe(false);
    expect(JSON.stringify(authorization)).not.toContain("payload");
    expect(() => authorizeProtectedAction({}, binding)).toThrow(ProtectedActionAuthorizationError);
  });

  it("atomically consumes a protected-action capability exactly once", async () => {
    const { authorization, consumedReceipt } = await durableAuthorizationFixture(binding);

    const results = await Promise.allSettled([
      Promise.resolve().then(() => consumeProtectedActionAuthorization(authorization, binding)),
      Promise.resolve().then(() => consumeProtectedActionAuthorization(authorization, binding)),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(isProtectedActionAuthorized(authorization, binding)).toBe(false);
    expect(() => consumeProtectedActionAuthorization(authorization, binding)).toThrow(
      ProtectedActionAuthorizationError,
    );
    expect(() => authorizeProtectedAction(consumedReceipt, binding)).toThrow(
      ProtectedActionAuthorizationError,
    );
  });

  it("refuses any changed protected-action binding without consuming the valid capability", async () => {
    const changes = [
      { ...binding, action: "transition_jira" as const },
      { ...binding, target: "APP-2" },
      { ...binding, payload: { body: "Changed after approval" } },
      { ...binding, worktreeHead: "b".repeat(40) },
    ];

    for (const changedBinding of changes) {
      const authorization = await durablyAuthorize(binding);
      expect(() => consumeProtectedActionAuthorization(authorization, changedBinding)).toThrow(
        ProtectedActionAuthorizationError,
      );
      expect(isProtectedActionAuthorized(authorization, binding)).toBe(true);
      expect(consumeProtectedActionAuthorization(authorization, binding)).toBe(authorization);
    }
  });

  it("fails closed for forged capabilities and non-canonical runtime bindings", async () => {
    const authorization = await durablyAuthorize(binding);
    const nonCanonicalBinding = { ...binding, payload: { value: Number.NaN } };

    expect(isProtectedActionAuthorized(null, binding)).toBe(false);
    expect(isProtectedActionAuthorized("forged", binding)).toBe(false);
    expect(isProtectedActionAuthorized({}, binding)).toBe(false);
    expect(isProtectedActionAuthorized(authorization, nonCanonicalBinding)).toBe(false);
    expect(() => consumeProtectedActionAuthorization(null, binding)).toThrow(
      ProtectedActionAuthorizationError,
    );
    expect(() => consumeProtectedActionAuthorization("forged", binding)).toThrow(
      ProtectedActionAuthorizationError,
    );
    expect(() => consumeProtectedActionAuthorization(authorization, nonCanonicalBinding)).toThrow(
      ProtectedActionAuthorizationError,
    );
    expect(consumeProtectedActionAuthorization(authorization, binding)).toBe(authorization);
  });
});
