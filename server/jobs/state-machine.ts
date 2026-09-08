import type { JobState, JobStateTransition } from "../../shared/contracts.ts";

export const allowedJobTransitions = Object.freeze({
  queued: Object.freeze(["classifying", "failed", "cancelled"]),
  classifying: Object.freeze(["ready", "completed", "failed", "cancelled"]),
  ready: Object.freeze(["running", "failed", "cancelled"]),
  running: Object.freeze([
    "validation_failed",
    "awaiting_approval",
    "completed",
    "failed",
    "cancelled",
  ]),
  validation_failed: Object.freeze(["running", "failed", "cancelled"]),
  awaiting_approval: Object.freeze(["executing_action", "failed", "cancelled"]),
  executing_action: Object.freeze(["awaiting_approval", "completed", "failed", "cancelled"]),
  completed: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
} satisfies Readonly<Record<JobState, readonly JobState[]>>);

export class InvalidJobTransitionError extends Error {
  constructor(
    readonly from: JobState,
    readonly to: JobState,
  ) {
    super(`Invalid job transition: ${from} -> ${to}.`);
    this.name = "InvalidJobTransitionError";
  }
}

export interface StatefulJob {
  readonly id: string;
  readonly state: JobState;
  readonly transitions: readonly JobStateTransition[];
  readonly updatedAt: string;
}

export function transitionJobState<T extends StatefulJob>(
  job: T,
  to: JobState,
  occurredAt: string,
  reason?: string,
): T {
  if (!allowedJobTransitions[job.state].some((allowed) => allowed === to)) {
    throw new InvalidJobTransitionError(job.state, to);
  }
  const transition: JobStateTransition = {
    from: job.state,
    to,
    occurredAt,
    ...(reason === undefined ? {} : { reason }),
  };
  return {
    ...job,
    state: to,
    updatedAt: occurredAt,
    transitions: [...job.transitions, transition],
  };
}
