import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeProtectedActionAuthorization } from "../../server/integrations/authorization.ts";
import type { ApprovalBinding } from "../../server/jobs/approval.ts";
import { JobStore } from "../../server/jobs/job-store.ts";
import { ApprovedActionExecutor } from "../../server/orchestration/action-executor.ts";

const stores: JobStore[] = [];
afterEach(async () => Promise.all(stores.splice(0).map((store) => store.close())));

async function approvedStore(
  binding: ApprovalBinding,
): Promise<{ store: JobStore; approvalId: string }> {
  const store = await JobStore.open({
    stateDir: await mkdtemp(path.join(tmpdir(), "neogent-action-")),
  });
  stores.push(store);
  let snapshot = await store.createJob(
    { id: binding.jobId, requestId: binding.requestId, issueKey: "APP-1" },
    0,
  );
  for (const state of ["classifying", "ready", "running", "awaiting_approval"] as const) {
    snapshot = await store.transitionJob(
      binding.jobId,
      state,
      snapshot.revision,
      new Date().toISOString(),
    );
  }
  const approvalId = "approval-1";
  snapshot = await store.requestApproval(
    { id: approvalId, binding },
    snapshot.revision,
    new Date().toISOString(),
  );
  await store.decideApproval(approvalId, true, snapshot.revision, new Date().toISOString());
  return { store, approvalId };
}

describe("approved protected action executor", () => {
  const binding: ApprovalBinding = {
    jobId: "job-1",
    requestId: "request-1",
    action: "commit",
    target: "neogent/app-1",
    payload: { message: "APP-1: fix" },
    worktreeHead: "0123456789abcdef",
  };

  it("records dispatch before executing and consumes the authorization exactly once", async () => {
    const { store, approvalId } = await approvedStore(binding);
    const dispatch = vi.fn(async (actualBinding, authorization) => {
      expect(store.snapshot().actions).toSatisfy(
        (actions: object) => Object.keys(actions).length === 1,
      );
      consumeProtectedActionAuthorization(authorization, actualBinding);
      return { commit: "abc" };
    });
    await new ApprovedActionExecutor(store).execute(approvalId, binding, { dispatch });
    const snapshot = store.snapshot();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(Object.values(snapshot.actions)[0]).toMatchObject({
      status: "completed",
      action: "commit",
    });
    expect(snapshot.jobs["job-1"]).toMatchObject({
      state: "awaiting_approval",
      completedActions: ["commit"],
    });
    await expect(
      new ApprovedActionExecutor(store).execute(approvalId, binding, { dispatch }),
    ).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("marks ambiguous dispatcher failures uncertain and never retries", async () => {
    const { store, approvalId } = await approvedStore(binding);
    const dispatch = vi.fn(async (actualBinding, authorization) => {
      consumeProtectedActionAuthorization(authorization, actualBinding);
      throw new Error("connection closed after write");
    });
    await expect(
      new ApprovedActionExecutor(store).execute(approvalId, binding, { dispatch }),
    ).rejects.toThrow("connection closed");
    expect(Object.values(store.snapshot().actions)[0]).toMatchObject({ status: "uncertain" });
    expect(store.snapshot().jobs["job-1"]?.state).toBe("failed");
    await expect(
      new ApprovedActionExecutor(store).execute(approvalId, binding, { dispatch }),
    ).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
