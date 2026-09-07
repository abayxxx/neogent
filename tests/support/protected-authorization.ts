import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  authorizeProtectedAction,
  type ProtectedActionAuthorization,
} from "../../server/integrations/authorization.ts";
import type { ApprovalBinding } from "../../server/jobs/approval.ts";
import { type DurableApprovalConsumption, JobStore } from "../../server/jobs/job-store.ts";

export interface DurableAuthorizationFixture {
  readonly authorization: ProtectedActionAuthorization;
  readonly consumedReceipt: DurableApprovalConsumption;
}

export async function durableAuthorizationFixture(
  binding: ApprovalBinding,
): Promise<DurableAuthorizationFixture> {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "neogent-authorization-test-"));
  const store = await JobStore.open({ stateDir });
  try {
    let snapshot = await store.createJob(
      {
        id: binding.jobId,
        requestId: binding.requestId,
        issueKey: binding.target,
        occurredAt: "2026-09-06T00:00:00.000Z",
      },
      0,
    );
    for (const [state, occurredAt] of [
      ["classifying", "2026-09-06T00:00:01.000Z"],
      ["ready", "2026-09-06T00:00:02.000Z"],
      ["running", "2026-09-06T00:00:03.000Z"],
      ["awaiting_approval", "2026-09-06T00:00:04.000Z"],
    ] as const) {
      snapshot = await store.transitionJob(binding.jobId, state, snapshot.revision, occurredAt);
    }
    const approvalId = `approval-${randomUUID()}`;
    snapshot = await store.requestApproval(
      { id: approvalId, binding },
      snapshot.revision,
      "2026-09-06T00:00:05.000Z",
    );
    snapshot = await store.decideApproval(
      approvalId,
      true,
      snapshot.revision,
      "2026-09-06T00:00:06.000Z",
    );
    const consumed = await store.consumeApproval(
      approvalId,
      binding,
      snapshot.revision,
      "2026-09-06T00:00:07.000Z",
    );
    return {
      authorization: authorizeProtectedAction(consumed.authorizationReceipt, binding),
      consumedReceipt: consumed.authorizationReceipt,
    };
  } finally {
    await store.close();
    await rm(stateDir, { force: true, recursive: true });
  }
}

export async function durablyAuthorize(
  binding: ApprovalBinding,
): Promise<ProtectedActionAuthorization> {
  return (await durableAuthorizationFixture(binding)).authorization;
}
