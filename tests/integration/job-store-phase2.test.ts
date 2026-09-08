import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobStore } from "../../server/jobs/job-store.ts";
import type { NormalizedJiraIssue } from "../../shared/contracts.ts";

const stores: JobStore[] = [];

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

async function openStore(): Promise<JobStore> {
  const stateDir = await mkdtemp(path.join(tmpdir(), "neogent-phase2-store-"));
  const store = await JobStore.open({ stateDir });
  stores.push(store);
  return store;
}

describe("Phase 2 durable job metadata", () => {
  it("redacts credential-shaped Jira text before durable storage", async () => {
    const store = await openStore();
    const sentinel = ["ghp", "AbCdEf0123456789AbCdEf0123456789"].join("_");
    const issue: NormalizedJiraIssue = {
      id: "1",
      key: "APP-1",
      projectKey: "APP",
      summary: `Investigate ${sentinel}`,
      description: `Authorization: Bearer ${sentinel}`,
      issueType: "Bug",
      status: "Open",
      components: [sentinel],
      labels: ["safe"],
      assigneeAccountId: sentinel,
      updatedAt: "2026-01-01T00:00:00.000Z",
      browseUrl: `https://example.test/browse/APP-1?token=${sentinel}`,
    };
    const snapshot = await store.createJob(
      { id: "job-secret", requestId: "request-secret", issueKey: issue.key, issue },
      0,
    );
    expect(JSON.stringify(snapshot)).not.toContain(sentinel);
    expect(snapshot.jobs["job-secret"]?.issue).toMatchObject({
      summary: "Investigate [REDACTED]",
      description: "Authorization: [REDACTED]",
      components: ["[REDACTED]"],
      assigneeAccountId: "[REDACTED]",
      browseUrl: "https://example.test/browse/APP-1?token=%5BREDACTED%5D",
    });
  });
  it("persists classification and a bounded runner result across reload", async () => {
    const store = await openStore();
    let snapshot = await store.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    snapshot = await store.transitionJob(
      "job-1",
      "classifying",
      snapshot.revision,
      "2026-01-01T00:00:01.000Z",
    );
    snapshot = await store.recordClassification(
      "job-1",
      { kind: "bug", reason: "Issue type is Bug", confidence: 1 },
      snapshot.revision,
      "2026-01-01T00:00:02.000Z",
    );
    snapshot = await store.transitionJob(
      "job-1",
      "ready",
      snapshot.revision,
      "2026-01-01T00:00:03.000Z",
    );
    snapshot = await store.transitionJob(
      "job-1",
      "running",
      snapshot.revision,
      "2026-01-01T00:00:04.000Z",
    );
    snapshot = await store.recordExecutionResult(
      "job-1",
      {
        backend: "codex-cli",
        status: "changes_ready",
        worktreeHead: "0123456789abcdef0123456789abcdef01234567",
        patchDigest: `sha256:${"a".repeat(64)}`,
        patchPreview: `+token=${["ghp", "AbCdEf0123456789AbCdEf0123456789"].join("_")}`,
        patchTruncated: false,
        summary: "Changed parser without exposing a token",
        validations: [
          { name: "test", status: "passed", exitCode: 0, output: "ok", durationMs: 12 },
        ],
      },
      snapshot.revision,
      "2026-01-01T00:00:05.000Z",
    );

    expect(snapshot.jobs["job-1"]).toMatchObject({
      classification: { kind: "bug", confidence: 1 },
      execution: {
        backend: "codex-cli",
        status: "changes_ready",
        patchPreview: "+token=[REDACTED]",
      },
      outcome: "changes_ready",
    });
    expect(snapshot.audit.map((event) => event.kind)).toContain("runner_result_recorded");
  });

  it("records unsupported and no-change work as explicit completed outcomes", async () => {
    const store = await openStore();
    let snapshot = await store.createJob(
      { id: "job-2", requestId: "request-2", issueKey: "APP-2" },
      0,
    );
    snapshot = await store.transitionJob(
      "job-2",
      "classifying",
      snapshot.revision,
      "2026-01-01T00:00:01.000Z",
    );
    snapshot = await store.recordClassification(
      "job-2",
      { kind: "unsupported", reason: "Ambiguous request", confidence: 0 },
      snapshot.revision,
      "2026-01-01T00:00:02.000Z",
    );
    expect(snapshot.jobs["job-2"]).toMatchObject({ state: "completed", outcome: "unsupported" });

    snapshot = await store.createJob(
      { id: "job-3", requestId: "request-3", issueKey: "APP-3" },
      snapshot.revision,
    );
    for (const state of ["classifying", "ready", "running"] as const) {
      snapshot = await store.transitionJob(
        "job-3",
        state,
        snapshot.revision,
        "2026-01-01T00:00:03.000Z",
      );
    }
    snapshot = await store.recordExecutionResult(
      "job-3",
      {
        backend: "claude-code",
        status: "no_changes",
        summary: "Repository already satisfies the request",
        validations: [],
      },
      snapshot.revision,
      "2026-01-01T00:00:04.000Z",
    );
    expect(snapshot.jobs["job-3"]).toMatchObject({ state: "completed", outcome: "no_changes" });
  });

  it("durably marks in-flight protected actions uncertain instead of retrying them", async () => {
    const store = await openStore();
    let snapshot = await store.createJob(
      { id: "job-4", requestId: "request-4", issueKey: "APP-4" },
      0,
    );
    snapshot = await store.beginAction(
      {
        jobId: "job-4",
        action: "comment_jira",
        idempotencyKey: "job-4:comment:v1",
        payloadDigest: `sha256:${"b".repeat(64)}`,
      },
      snapshot.revision,
      "2026-01-01T00:00:01.000Z",
    );
    await expect(
      store.beginAction(
        {
          jobId: "job-4",
          action: "comment_jira",
          idempotencyKey: "job-4:comment:v1",
          payloadDigest: `sha256:${"b".repeat(64)}`,
        },
        snapshot.revision,
        "2026-01-01T00:00:02.000Z",
      ),
    ).rejects.toThrow(/already exists|replay/i);
    snapshot = await store.markActionUncertain(
      "job-4:comment:v1",
      snapshot.revision,
      "2026-01-01T00:00:03.000Z",
      "process restarted after dispatch",
    );
    expect(snapshot.actions["job-4:comment:v1"]).toMatchObject({ status: "uncertain" });
    expect(snapshot.audit.at(-1)?.kind).toBe("action_uncertain");
  });

  it("fails in-memory work and marks executing actions uncertain during restart recovery", async () => {
    const store = await openStore();
    let snapshot = await store.createJob(
      { id: "job-restart", requestId: "request-restart", issueKey: "APP-9" },
      0,
    );
    snapshot = await store.beginAction(
      {
        jobId: "job-restart",
        action: "commit",
        idempotencyKey: "job-restart:commit:v1",
        payloadDigest: `sha256:${"c".repeat(64)}`,
      },
      snapshot.revision,
      "2026-01-01T00:00:01.000Z",
    );
    snapshot = await store.reconcileInterruptedWork("2026-01-01T00:00:02.000Z");
    expect(snapshot.actions["job-restart:commit:v1"]).toMatchObject({ status: "uncertain" });
    expect(snapshot.jobs["job-restart"]).toMatchObject({ state: "failed" });
    expect(snapshot.audit.map((event) => event.kind)).toContain("action_uncertain");
  });
});
