import { randomUUID } from "node:crypto";
import type { ActionType, AutomationPolicy } from "../../shared/contracts.ts";
import type { ApprovalBinding } from "../jobs/approval.ts";
import type { JobStore, JobStoreSnapshot, StoredJob } from "../jobs/job-store.ts";
import { planNextAction } from "./action-chain.ts";
import { ApprovedActionExecutor, type ProtectedActionDispatcher } from "./action-executor.ts";

export interface ActionChainDependencies {
  readonly store: JobStore;
  readonly policy: () => Promise<AutomationPolicy>;
  readonly bindingFor: (
    job: StoredJob,
    action: ActionType,
    previousResult?: unknown,
  ) => Promise<ApprovalBinding>;
  readonly dispatcherFor: (binding: ApprovalBinding) => Promise<ProtectedActionDispatcher>;
  readonly onUpdate?: (snapshot: JobStoreSnapshot, jobId: string) => void;
  readonly createApprovalId?: () => string;
}

function activeApproval(snapshot: JobStoreSnapshot, jobId: string): boolean {
  return Object.values(snapshot.approvals).some(
    (approval) =>
      approval.jobId === jobId && (approval.status === "pending" || approval.status === "approved"),
  );
}

export class ActionChainCoordinator {
  readonly #dependencies: ActionChainDependencies;

  constructor(dependencies: ActionChainDependencies) {
    this.#dependencies = dependencies;
  }

  async advance(
    jobId: string,
    previousResult?: unknown,
    signal?: AbortSignal,
  ): Promise<JobStoreSnapshot> {
    signal?.throwIfAborted();
    let snapshot = this.#dependencies.store.snapshot();
    const job = snapshot.jobs[jobId];
    if (!job) throw new Error("Job not found.");
    if (job.state !== "awaiting_approval" || activeApproval(snapshot, jobId)) return snapshot;
    const decision = planNextAction(job.completedActions, await this.#dependencies.policy());
    if (decision.state === "complete") return snapshot;
    const binding = await this.#dependencies.bindingFor(job, decision.action, previousResult);
    if (
      binding.jobId !== job.id ||
      binding.requestId !== job.requestId ||
      binding.action !== decision.action
    ) {
      throw new Error("The action-chain binding does not match the durable job.");
    }
    const approvalId = this.#dependencies.createApprovalId?.() ?? `approval-${randomUUID()}`;
    snapshot = await this.#dependencies.store.requestApproval(
      { id: approvalId, binding },
      snapshot.revision,
      new Date().toISOString(),
    );
    this.#dependencies.onUpdate?.(snapshot, jobId);
    if (decision.state === "manual") return snapshot;
    const currentJob = snapshot.jobs[jobId];
    if (!currentJob) throw new Error("Job not found.");
    const rechecked = planNextAction(
      currentJob.completedActions,
      await this.#dependencies.policy(),
    );
    if (rechecked.state !== "automatic" || rechecked.action !== binding.action) return snapshot;
    snapshot = await this.#dependencies.store.decideApproval(
      approvalId,
      true,
      snapshot.revision,
      new Date().toISOString(),
    );
    const dispatcher = await this.#dependencies.dispatcherFor(binding);
    const finalCheck = planNextAction(
      this.#dependencies.store.snapshot().jobs[jobId]?.completedActions ?? [],
      await this.#dependencies.policy(),
    );
    if (finalCheck.state !== "automatic" || finalCheck.action !== binding.action) {
      return this.#dependencies.store.snapshot();
    }
    const executed = await new ApprovedActionExecutor(this.#dependencies.store).execute(
      approvalId,
      binding,
      dispatcher,
      signal,
    );
    snapshot = this.#dependencies.store.snapshot();
    this.#dependencies.onUpdate?.(snapshot, jobId);
    return this.advance(jobId, executed.result, signal);
  }
}
