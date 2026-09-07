import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeProtectedAction,
  isProtectedActionAuthorized,
} from "../../server/integrations/authorization.ts";
import { canonicalApprovalDigest } from "../../server/jobs/approval.ts";
import {
  ApprovalReplayError,
  JobStore,
  JobStoreDurabilityError,
  JobStoreLockedError,
  RevisionConflictError,
  StateCorruptionError,
} from "../../server/jobs/job-store.ts";

const stores: JobStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

async function stateDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "neogent-job-store-"));
}

async function open(
  stateDirectory: string,
  options: Parameters<typeof JobStore.open>[0] = { stateDir: stateDirectory },
) {
  const store = await JobStore.open({ ...options, stateDir: stateDirectory });
  stores.push(store);
  return store;
}

describe("durable job store", () => {
  it("validates store boundaries and keeps the mutation queue usable after rejection", async () => {
    await expect(JobStore.open({ stateDir: "relative" })).rejects.toThrow("absolute");
    await expect(JobStore.open({ stateDir: await stateDir(), maxOutputBytes: 0 })).rejects.toThrow(
      "positive",
    );
    const store = await open(await stateDir());
    const created = await store.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    await expect(
      store.createJob({ id: "job-1", requestId: "request-1", issueKey: "APP-1" }, created.revision),
    ).rejects.toThrow("already exists");
    await expect(
      store.transitionJob("missing", "cancelled", created.revision, "2026-01-01T00:00:01.000Z"),
    ).rejects.toThrow("not found");
    const binding = {
      jobId: "job-1",
      requestId: "request-1",
      action: "commit" as const,
      target: "fix/app-1",
      payload: null,
      worktreeHead: "abc123",
    };
    await expect(
      store.requestApproval(
        { id: "approval-early", binding },
        created.revision,
        "2026-01-01T00:00:01.000Z",
      ),
    ).rejects.toThrow("not awaiting");
    await expect(
      store.decideApproval("missing", true, created.revision, "2026-01-01T00:00:01.000Z"),
    ).rejects.toThrow("not found");
    const cancelled = await store.transitionJob(
      "job-1",
      "cancelled",
      created.revision,
      "2026-01-01T00:00:02.000Z",
      "operator request",
    );
    expect(cancelled.audit.at(-1)).toMatchObject({
      kind: "job_cancelled",
      details: { "/from": "queued", "/to": "cancelled", "/reason": "operator request" },
    });
    await store.close();
    await store.close();
    stores.splice(stores.indexOf(store), 1);
    await expect(
      store.appendAudit(
        {
          id: "closed",
          kind: "action_failed",
          occurredAt: "2026-01-01T00:00:03.000Z",
          summary: "closed",
          details: {},
        },
        cancelled.revision,
      ),
    ).rejects.toThrow("closed");
  });

  it("recovers a mid-job snapshot after an abrupt writer process death", async () => {
    const directory = await stateDir();
    const moduleUrl = pathToFileURL(path.resolve("server/jobs/job-store.ts")).href;
    const script = `
      import { JobStore } from ${JSON.stringify(moduleUrl)};
      const store = await JobStore.open({ stateDir: ${JSON.stringify(directory)} });
      const created = await store.createJob({ id: "job-killed", requestId: "request-killed", issueKey: "APP-9" }, 0);
      await store.transitionJob("job-killed", "classifying", created.revision, "2026-01-01T00:00:01.000Z");
      process.stdout.write("READY\\n");
      setInterval(() => {}, 60_000);
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--eval", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes("READY\n")) resolve();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`writer exited early (${code}): ${stderr}`)));
    });
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    const recovered = await open(directory);
    expect(recovered.snapshot().jobs["job-killed"]?.state).toBe("classifying");
  });

  it("closes and reopens mid-job with its versioned state and hash-chained audit ledger", async () => {
    const directory = await stateDir();
    const first = await open(directory);
    const created = await first.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    const advanced = await first.transitionJob(
      "job-1",
      "classifying",
      created.revision,
      "2026-01-01T00:00:01.000Z",
    );
    await first.close();
    stores.splice(stores.indexOf(first), 1);

    const reopened = await open(directory);
    const snapshot = reopened.snapshot();
    expect(snapshot.version).toBe(1);
    expect(snapshot.revision).toBe(advanced.revision);
    expect(snapshot.jobs["job-1"]?.state).toBe("classifying");
    expect(snapshot.audit).toHaveLength(2);
    expect(snapshot.audit[1]?.previousHash).toBe(snapshot.audit[0]?.hash);
    expect(snapshot.audit.every((event) => /^sha256:[a-f0-9]{64}$/.test(event.hash))).toBe(true);
  });

  it("repairs existing snapshot permissions to owner-only when reopening", async () => {
    const directory = await stateDir();
    const first = await open(directory);
    await first.close();
    stores.splice(stores.indexOf(first), 1);
    const statePath = path.join(directory, "jobs.v1.json");
    await chmod(statePath, 0o644);
    expect((await stat(statePath)).mode & 0o777).toBe(0o644);

    await open(directory);
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
  });

  it("serializes concurrent mutations and enforces expected revisions", async () => {
    const store = await open(await stateDir());
    const created = await store.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    const results = await Promise.allSettled([
      store.transitionJob("job-1", "classifying", created.revision, "2026-01-01T00:00:01.000Z"),
      store.transitionJob("job-1", "cancelled", created.revision, "2026-01-01T00:00:02.000Z"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ reason: expect.any(RevisionConflictError) });
    expect(store.snapshot().revision).toBe(created.revision + 1);
  });

  it("rejects a second writer while preserving owner permissions", async () => {
    const directory = await stateDir();
    await open(directory);
    await expect(JobStore.open({ stateDir: directory })).rejects.toBeInstanceOf(
      JobStoreLockedError,
    );
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(directory, "jobs.v1.json"))).mode & 0o777).toBe(0o600);
  });

  it("allows only one concurrent stale-lock claimant to become the writer", async () => {
    const directory = await stateDir();
    const seed = await open(directory);
    await seed.close();
    stores.splice(stores.indexOf(seed), 1);
    await writeFile(path.join(directory, "jobs.v1.lock"), "2147483647\n", { mode: 0o600 });
    const claimants = await Promise.allSettled([
      JobStore.open({ stateDir: directory }),
      JobStore.open({ stateDir: directory }),
    ]);
    const winners = claimants.filter((claimant) => claimant.status === "fulfilled");
    expect(winners).toHaveLength(1);
    expect(claimants.filter((claimant) => claimant.status === "rejected")).toHaveLength(1);
    const winner = winners[0];
    if (winner?.status !== "fulfilled") throw new Error("Expected a lock winner.");
    await winner.value.close();
  });

  it("leaves the prior durable and in-memory state intact when persistence fails before rename", async () => {
    const directory = await stateDir();
    let fail = false;
    const store = await open(directory, {
      stateDir: directory,
      faultInjector(stage) {
        if (fail && stage === "beforeRename") throw new Error("injected failure");
      },
    });
    const created = await store.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    const before = await readFile(path.join(directory, "jobs.v1.json"), "utf8");
    fail = true;
    await expect(
      store.transitionJob("job-1", "classifying", created.revision, "2026-01-01T00:00:01.000Z"),
    ).rejects.toThrow("injected failure");
    expect(store.snapshot().jobs["job-1"]?.state).toBe("queued");
    expect(await readFile(path.join(directory, "jobs.v1.json"), "utf8")).toBe(before);
  });

  it("reconciles the committed revision and poisons writes after a post-rename sync failure", async () => {
    const directory = await stateDir();
    let fail = false;
    const store = await open(directory, {
      stateDir: directory,
      faultInjector(stage) {
        if (fail && stage === "afterRename") throw new Error("injected directory sync failure");
      },
    });
    const created = await store.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    fail = true;
    await expect(
      store.transitionJob("job-1", "classifying", created.revision, "2026-01-01T00:00:01.000Z"),
    ).rejects.toBeInstanceOf(JobStoreDurabilityError);
    expect(store.snapshot().jobs["job-1"]?.state).toBe("classifying");
    const durableText = await readFile(path.join(directory, "jobs.v1.json"), "utf8");
    expect(durableText).toContain('"state": "classifying"');
    await expect(
      store.transitionJob("job-1", "ready", created.revision + 1, "2026-01-01T00:00:02.000Z"),
    ).rejects.toBeInstanceOf(JobStoreDurabilityError);
  });

  it("reports corrupt state without overwriting the evidence bytes", async () => {
    const directory = await stateDir();
    const store = await open(directory);
    await store.close();
    stores.splice(stores.indexOf(store), 1);
    const statePath = path.join(directory, "jobs.v1.json");
    const corrupt = Buffer.from("{not valid JSON\n");
    await writeFile(statePath, corrupt);
    await expect(JobStore.open({ stateDir: directory })).rejects.toMatchObject({
      name: "StateCorruptionError",
      statePath,
      publicMessage: expect.stringContaining("preserved"),
    } satisfies Partial<StateCorruptionError>);
    expect(await readFile(statePath)).toEqual(corrupt);
  });

  it("detects a structurally valid but tampered audit hash chain", async () => {
    const directory = await stateDir();
    const store = await open(directory);
    await store.createJob({ id: "job-1", requestId: "request-1", issueKey: "APP-1" }, 0);
    await store.close();
    stores.splice(stores.indexOf(store), 1);
    const statePath = path.join(directory, "jobs.v1.json");
    const decoded: unknown = JSON.parse(await readFile(statePath, "utf8"));
    if (
      typeof decoded !== "object" ||
      decoded === null ||
      !("audit" in decoded) ||
      !Array.isArray(decoded.audit) ||
      typeof decoded.audit[0] !== "object" ||
      decoded.audit[0] === null
    ) {
      throw new Error("Unexpected test snapshot shape.");
    }
    Reflect.set(decoded.audit[0], "summary", "tampered");
    const tampered = `${JSON.stringify(decoded)}\n`;
    await writeFile(statePath, tampered);
    await expect(JobStore.open({ stateDir: directory })).rejects.toBeInstanceOf(
      StateCorruptionError,
    );
    expect(await readFile(statePath, "utf8")).toBe(tampered);
  });

  it("rejects stale and replayed approvals across reload", async () => {
    const directory = await stateDir();
    const store = await open(directory);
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
    snapshot = await store.transitionJob(
      "job-1",
      "ready",
      snapshot.revision,
      "2026-01-01T00:00:02.000Z",
    );
    snapshot = await store.transitionJob(
      "job-1",
      "running",
      snapshot.revision,
      "2026-01-01T00:00:03.000Z",
    );
    snapshot = await store.transitionJob(
      "job-1",
      "awaiting_approval",
      snapshot.revision,
      "2026-01-01T00:00:04.000Z",
    );
    const binding = {
      jobId: "job-1",
      requestId: "request-1",
      action: "commit" as const,
      target: "fix/app-1",
      payload: { message: "fix: importer" },
      worktreeHead: "abc123",
    };
    snapshot = await store.requestApproval(
      { id: "approval-1", binding },
      snapshot.revision,
      "2026-01-01T00:00:05.000Z",
    );
    await expect(
      store.requestApproval(
        { id: "approval-duplicate", binding },
        snapshot.revision,
        "2026-01-01T00:00:05.500Z",
      ),
    ).rejects.toBeInstanceOf(ApprovalReplayError);
    snapshot = await store.decideApproval(
      "approval-1",
      true,
      snapshot.revision,
      "2026-01-01T00:00:06.000Z",
    );
    const beforeBypass = snapshot;
    await expect(
      store.transitionJob(
        "job-1",
        "executing_action",
        snapshot.revision,
        "2026-01-01T00:00:06.500Z",
      ),
    ).rejects.toThrow("approval");
    expect(store.snapshot()).toEqual(beforeBypass);
    await expect(
      store.consumeApproval(
        "approval-1",
        { ...binding, worktreeHead: "changed" },
        snapshot.revision,
        "2026-01-01T00:00:07.000Z",
      ),
    ).rejects.toThrow("stale");
    const consumed = await Promise.allSettled([
      store.consumeApproval("approval-1", binding, snapshot.revision, "2026-01-01T00:00:08.000Z"),
      store.consumeApproval("approval-1", binding, snapshot.revision, "2026-01-01T00:00:08.000Z"),
    ]);
    expect(consumed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(consumed.filter((result) => result.status === "rejected")).toHaveLength(1);
    const fulfilled = consumed.find((result) => result.status === "fulfilled");
    if (fulfilled?.status !== "fulfilled") throw new Error("Expected one consumed approval.");
    const authorization = authorizeProtectedAction(fulfilled.value.authorizationReceipt, binding);
    expect(isProtectedActionAuthorized(authorization, binding)).toBe(true);
    expect(() => authorizeProtectedAction(fulfilled.value.authorizationReceipt, binding)).toThrow(
      "invalid or stale",
    );
    snapshot = fulfilled.value;
    expect(snapshot.revision).toBe(beforeBypass.revision + 1);
    expect(snapshot.jobs["job-1"]?.state).toBe("executing_action");
    expect(snapshot.jobs["job-1"]?.transitions.at(-1)).toMatchObject({
      from: "awaiting_approval",
      to: "executing_action",
      occurredAt: "2026-01-01T00:00:08.000Z",
    });
    expect(snapshot.approvals["approval-1"]).toMatchObject({
      decidedAt: "2026-01-01T00:00:06.000Z",
      consumedAt: "2026-01-01T00:00:08.000Z",
    });
    expect(snapshot.audit.at(-1)).toMatchObject({
      kind: "action_started",
      details: expect.objectContaining({
        "/action": "commit",
        "/from": "awaiting_approval",
        "/to": "executing_action",
      }),
    });
    await store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = await open(directory);
    expect(reopened.snapshot().approvals["approval-1"]?.payloadDigest).toBe(
      canonicalApprovalDigest(binding),
    );
    await expect(
      reopened.consumeApproval(
        "approval-1",
        binding,
        snapshot.revision,
        "2026-01-01T00:00:09.000Z",
      ),
    ).rejects.toBeInstanceOf(ApprovalReplayError);
  });

  it("binds authorization receipts to persisted approval data across an async write", async () => {
    let mutateDuringConsume = false;
    const binding = {
      jobId: "job-toctou",
      requestId: "request-toctou",
      action: "comment_jira" as const,
      target: "APP-1",
      payload: { body: "approved" },
      worktreeHead: "abc123",
    };
    const approvedBinding = structuredClone(binding);
    const store = await open(await stateDir(), {
      faultInjector(stage) {
        if (stage === "beforeRename" && mutateDuringConsume) {
          binding.target = "APP-2";
          binding.payload.body = "altered";
          binding.worktreeHead = "changed";
          mutateDuringConsume = false;
        }
      },
    });
    let snapshot = await store.createJob(
      { id: binding.jobId, requestId: binding.requestId, issueKey: binding.target },
      0,
    );
    for (const [state, occurredAt] of [
      ["classifying", "2026-01-01T00:00:01.000Z"],
      ["ready", "2026-01-01T00:00:02.000Z"],
      ["running", "2026-01-01T00:00:03.000Z"],
      ["awaiting_approval", "2026-01-01T00:00:04.000Z"],
    ] as const) {
      snapshot = await store.transitionJob(binding.jobId, state, snapshot.revision, occurredAt);
    }
    snapshot = await store.requestApproval(
      { id: "approval-toctou", binding },
      snapshot.revision,
      "2026-01-01T00:00:05.000Z",
    );
    snapshot = await store.decideApproval(
      "approval-toctou",
      true,
      snapshot.revision,
      "2026-01-01T00:00:06.000Z",
    );

    mutateDuringConsume = true;
    const consumed = await store.consumeApproval(
      "approval-toctou",
      binding,
      snapshot.revision,
      "2026-01-01T00:00:07.000Z",
    );

    expect(() => authorizeProtectedAction(consumed.authorizationReceipt, binding)).toThrow(
      "invalid or stale",
    );
    expect(
      isProtectedActionAuthorized(
        authorizeProtectedAction(consumed.authorizationReceipt, approvedBinding),
        approvedBinding,
      ),
    ).toBe(true);
    expect(consumed.approvals["approval-toctou"]?.payloadDigest).toBe(
      canonicalApprovalDigest(approvedBinding),
    );
  });

  it("stales live approvals when their job is cancelled and never executes them", async () => {
    const store = await open(await stateDir());
    let snapshot = await store.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    for (const [state, occurredAt] of [
      ["classifying", "2026-01-01T00:00:01.000Z"],
      ["ready", "2026-01-01T00:00:02.000Z"],
      ["running", "2026-01-01T00:00:03.000Z"],
      ["awaiting_approval", "2026-01-01T00:00:04.000Z"],
    ] as const) {
      snapshot = await store.transitionJob("job-1", state, snapshot.revision, occurredAt);
    }
    const binding = {
      jobId: "job-1",
      requestId: "request-1",
      action: "commit" as const,
      target: "fix/app-1",
      payload: { message: "fix" },
      worktreeHead: "abc123",
    };
    snapshot = await store.requestApproval(
      { id: "approval-1", binding },
      snapshot.revision,
      "2026-01-01T00:00:05.000Z",
    );
    snapshot = await store.decideApproval(
      "approval-1",
      true,
      snapshot.revision,
      "2026-01-01T00:00:06.000Z",
    );
    snapshot = await store.transitionJob(
      "job-1",
      "cancelled",
      snapshot.revision,
      "2026-01-01T00:00:07.000Z",
      "GITHUB_TOKEN=supersecret",
    );
    expect(snapshot.approvals["approval-1"]?.status).toBe("stale");
    expect(snapshot.approvals["approval-1"]?.decidedAt).toBe("2026-01-01T00:00:06.000Z");
    expect(snapshot.jobs["job-1"]?.transitions.at(-1)?.reason).toBe("GITHUB_TOKEN=[REDACTED]");
    expect(JSON.stringify(snapshot)).not.toContain("supersecret");
    await expect(
      store.consumeApproval("approval-1", binding, snapshot.revision, "2026-01-01T00:00:08.000Z"),
    ).rejects.toThrow();
  });

  it("redacts recursive audit details and caps persisted output", async () => {
    const directory = await stateDir();
    const store = await open(directory, { stateDir: directory, maxOutputBytes: 16 });
    const standaloneProviderToken = ["sk-ant-api03-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(
      "",
    );
    const created = await store.createJob(
      { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
      0,
    );
    const saved = await store.appendAudit(
      {
        id: "event-output",
        jobId: "job-1",
        kind: "action_failed",
        occurredAt: "2026-01-01T00:00:01.000Z",
        summary: `provider failed ${standaloneProviderToken}`,
        details: {
          nested: { password: "hunter2" },
          provider: standaloneProviderToken,
          output: "0123456789abcdefghijklmnopqrstuvwxyz",
        },
      },
      created.revision,
    );
    const event = saved.audit.at(-1);
    expect(JSON.stringify(event)).not.toContain("hunter2");
    expect(JSON.stringify(event)).not.toContain("supersecret");
    expect(JSON.stringify(event)).not.toContain(standaloneProviderToken);
    expect(event?.details["/provider"]).toBe("[REDACTED]");
    expect(event?.details["/nested/password"]).toBe("[REDACTED]");
    expect(Buffer.byteLength(String(event?.details["/output"]))).toBeLessThanOrEqual(16);
    expect(event?.details["$truncated:/output"]).toBe(true);
  });
});
