import { createHash } from "node:crypto";
import { ACTION_DEPENDENCIES, ACTION_TYPES, type ActionType } from "../../shared/contracts.ts";
import {
  authorizeProtectedAction,
  type ProtectedActionAuthorization,
} from "../integrations/authorization.ts";
import type { ApprovalBinding } from "../jobs/approval.ts";
import { canonicalApprovalDigest } from "../jobs/approval.ts";
import { type JobStore, RevisionConflictError } from "../jobs/job-store.ts";

export interface ProtectedActionDispatcher {
  dispatch(
    binding: ApprovalBinding,
    authorization: ProtectedActionAuthorization,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

function idempotencyKey(binding: ApprovalBinding): string {
  return `${binding.jobId}:${binding.action}:${createHash("sha256")
    .update(canonicalApprovalDigest(binding))
    .digest("hex")}`;
}

function exactDependencies(action: ActionType, completed: readonly ActionType[]): boolean {
  const required = ACTION_DEPENDENCIES[action];
  return (
    completed.length === required.length &&
    required.every((dependency, index) => completed[index] === dependency)
  );
}

export class ApprovedActionExecutor {
  readonly #store: JobStore;

  constructor(store: JobStore) {
    this.#store = store;
  }

  async execute(
    approvalId: string,
    binding: ApprovalBinding,
    dispatcher: ProtectedActionDispatcher,
    signal?: AbortSignal,
  ): Promise<{ readonly result: unknown; readonly revision: number }> {
    signal?.throwIfAborted();
    let snapshot = this.#store.snapshot();
    const job = snapshot.jobs[binding.jobId];
    if (!job) throw new Error("Job not found.");
    if (
      !ACTION_TYPES.includes(binding.action) ||
      !exactDependencies(binding.action, job.completedActions)
    ) {
      throw new Error("Protected action dependencies are incomplete or out of order.");
    }
    const consumed = await this.#store.consumeApproval(
      approvalId,
      binding,
      snapshot.revision,
      new Date().toISOString(),
    );
    const authorization = authorizeProtectedAction(consumed.authorizationReceipt, binding);
    const key = idempotencyKey(binding);
    snapshot = await this.#store.beginAction(
      {
        jobId: binding.jobId,
        action: binding.action,
        idempotencyKey: key,
        payloadDigest: canonicalApprovalDigest(binding),
      },
      consumed.revision,
      new Date().toISOString(),
    );
    try {
      signal?.throwIfAborted();
      const result = await dispatcher.dispatch(binding, authorization, signal);
      signal?.throwIfAborted();
      snapshot = await this.#store.completeAction(key, snapshot.revision, new Date().toISOString());
      const nextState = binding.action === ACTION_TYPES.at(-1) ? "completed" : "awaiting_approval";
      snapshot = await this.#store.transitionJob(
        binding.jobId,
        nextState,
        snapshot.revision,
        new Date().toISOString(),
      );
      return { result, revision: snapshot.revision };
    } catch (error) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = this.#store.snapshot();
        if (current.actions[key]?.status !== "executing") {
          snapshot = current;
          break;
        }
        try {
          snapshot = await this.#store.markActionUncertain(
            key,
            current.revision,
            new Date().toISOString(),
            "The dispatcher failed after durable pre-dispatch recording; reconcile before retrying.",
          );
          break;
        } catch (recoveryError) {
          if (!(recoveryError instanceof RevisionConflictError)) throw recoveryError;
          if (attempt === 2) throw error;
        }
      }
      const currentJob = snapshot.jobs[binding.jobId];
      if (currentJob && !["completed", "failed", "cancelled"].includes(currentJob.state)) {
        await this.#store.transitionJob(
          binding.jobId,
          "failed",
          snapshot.revision,
          new Date().toISOString(),
          error instanceof Error ? error.message : "Protected action failed.",
        );
      }
      throw error;
    }
  }
}
