import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeProtectedActionAuthorization } from "../../server/integrations/authorization.ts";
import type { ApprovalBinding } from "../../server/jobs/approval.ts";
import { JobStore } from "../../server/jobs/job-store.ts";
import { ApprovedActionExecutor } from "../../server/orchestration/action-executor.ts";
import { ActionChainCoordinator } from "../../server/orchestration/chain-coordinator.ts";
import {
  ACTION_TYPES,
  AUTOMATION_POLICY_DEFAULTS,
  type AutomationPolicy,
} from "../../shared/contracts.ts";

const stores: JobStore[] = [];
afterEach(async () => Promise.all(stores.splice(0).map((store) => store.close())));

async function waitingStore(): Promise<JobStore> {
  const store = await JobStore.open({
    stateDir: await mkdtemp(path.join(tmpdir(), "neogent-chain-")),
  });
  stores.push(store);
  let snapshot = await store.createJob(
    { id: "job-1", requestId: "request-1", issueKey: "APP-1" },
    0,
  );
  for (const state of ["classifying", "ready", "running", "awaiting_approval"] as const) {
    snapshot = await store.transitionJob(
      "job-1",
      state,
      snapshot.revision,
      new Date().toISOString(),
    );
  }
  return store;
}

function binding(action: (typeof ACTION_TYPES)[number]): ApprovalBinding {
  return {
    jobId: "job-1",
    requestId: "request-1",
    action,
    target: `target-${action}`,
    payload: { action },
    worktreeHead: "a".repeat(40),
  };
}

function dispatcher(dispatch = vi.fn()) {
  return {
    dispatch,
    factory: async () => ({
      dispatch: async (actual: ApprovalBinding, authorization: unknown) => {
        consumeProtectedActionAuthorization(authorization, actual);
        dispatch(actual.action);
        return actual.action === "create_pull_request"
          ? { links: { html: "https://bitbucket.org/acme/app/pull-requests/1" } }
          : { action: actual.action };
      },
    }),
  };
}

function approvalIds(): () => string {
  let sequence = 0;
  return () => {
    sequence += 1;
    return `approval-${sequence}`;
  };
}

describe("durable protected action-chain coordinator", () => {
  it("executes every enabled action exactly once in dependency order", async () => {
    const store = await waitingStore();
    const dispatched = dispatcher();
    const policy: AutomationPolicy = {
      autoCommit: true,
      autoPush: true,
      autoCreatePullRequest: true,
      autoCommentJira: true,
      autoTransitionJira: true,
    };
    const onUpdate = vi.fn();
    await new ActionChainCoordinator({
      store,
      policy: async () => policy,
      bindingFor: async (_job, action) => binding(action),
      dispatcherFor: dispatched.factory,
      onUpdate,
      createApprovalId: approvalIds(),
    }).advance("job-1");

    expect(dispatched.dispatch).toHaveBeenCalledTimes(5);
    expect(onUpdate).toHaveBeenCalled();
    expect(dispatched.dispatch.mock.calls.map(([action]) => action)).toEqual(ACTION_TYPES);
    expect(store.snapshot().jobs["job-1"]).toMatchObject({
      state: "completed",
      outcome: "actions_completed",
      completedActions: ACTION_TYPES,
    });
  });

  it("pauses on a manual prerequisite then resumes without skipping it", async () => {
    const store = await waitingStore();
    const dispatched = dispatcher();
    const coordinator = new ActionChainCoordinator({
      store,
      policy: async () => ({ ...AUTOMATION_POLICY_DEFAULTS, autoPush: true }),
      bindingFor: async (_job, action) => binding(action),
      dispatcherFor: dispatched.factory,
      createApprovalId: approvalIds(),
    });
    let snapshot = await coordinator.advance("job-1");
    expect(dispatched.dispatch).not.toHaveBeenCalled();
    const commitApproval = Object.values(snapshot.approvals).find(
      (candidate) => candidate.action === "commit",
    );
    if (!commitApproval) throw new Error("Missing commit approval.");
    snapshot = await store.decideApproval(
      commitApproval.id,
      true,
      snapshot.revision,
      new Date().toISOString(),
    );
    await new ApprovedActionExecutor(store).execute(
      commitApproval.id,
      binding("commit"),
      await dispatched.factory(),
    );
    snapshot = await coordinator.advance("job-1");
    expect(dispatched.dispatch.mock.calls.map(([action]) => action)).toEqual(["commit", "push"]);
    expect(snapshot.jobs["job-1"]?.completedActions).toEqual(["commit", "push"]);
    expect(
      Object.values(snapshot.approvals).find((candidate) => candidate.status === "pending"),
    ).toMatchObject({ action: "create_pull_request" });

    const unchanged = await coordinator.advance("job-1");
    expect(unchanged.revision).toBe(snapshot.revision);
  });

  it("fails closed for missing jobs and mismatched bindings", async () => {
    const store = await waitingStore();
    const coordinator = new ActionChainCoordinator({
      store,
      policy: async () => ({ ...AUTOMATION_POLICY_DEFAULTS, autoCommit: true }),
      bindingFor: async () => ({ ...binding("commit"), requestId: "another-request" }),
      dispatcherFor: dispatcher().factory,
    });
    await expect(coordinator.advance("missing")).rejects.toThrow("Job not found");
    await expect(coordinator.advance("job-1")).rejects.toThrow("does not match");
  });

  it("leaves an exact approval pending if automation is disabled during policy recheck", async () => {
    const store = await waitingStore();
    let calls = 0;
    const dispatched = dispatcher();
    const snapshot = await new ActionChainCoordinator({
      store,
      policy: async () => {
        calls += 1;
        return { ...AUTOMATION_POLICY_DEFAULTS, autoCommit: calls === 1 };
      },
      bindingFor: async (_job, action) => binding(action),
      dispatcherFor: dispatched.factory,
    }).advance("job-1");
    expect(dispatched.dispatch).not.toHaveBeenCalled();
    expect(Object.values(snapshot.approvals)[0]).toMatchObject({
      action: "commit",
      status: "pending",
    });
  });

  it("does not dispatch if automation is disabled after approval but before dispatch", async () => {
    const store = await waitingStore();
    let calls = 0;
    const dispatched = dispatcher();
    const snapshot = await new ActionChainCoordinator({
      store,
      policy: async () => {
        calls += 1;
        return { ...AUTOMATION_POLICY_DEFAULTS, autoCommit: calls <= 2 };
      },
      bindingFor: async (_job, action) => binding(action),
      dispatcherFor: dispatched.factory,
    }).advance("job-1");
    expect(dispatched.dispatch).not.toHaveBeenCalled();
    expect(Object.values(snapshot.approvals)[0]).toMatchObject({
      action: "commit",
      status: "approved",
    });
  });
});
