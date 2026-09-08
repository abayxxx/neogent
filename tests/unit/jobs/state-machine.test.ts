import { describe, expect, it } from "vitest";
import {
  allowedJobTransitions,
  InvalidJobTransitionError,
  transitionJobState,
} from "../../../server/jobs/state-machine.ts";
import { JOB_STATES, type JobState } from "../../../shared/contracts.ts";

describe("job state machine", () => {
  const expected = {
    queued: ["classifying", "failed", "cancelled"],
    classifying: ["ready", "completed", "failed", "cancelled"],
    ready: ["running", "failed", "cancelled"],
    running: ["validation_failed", "awaiting_approval", "completed", "failed", "cancelled"],
    validation_failed: ["running", "failed", "cancelled"],
    awaiting_approval: ["executing_action", "failed", "cancelled"],
    executing_action: ["awaiting_approval", "completed", "failed", "cancelled"],
    completed: [],
    failed: [],
    cancelled: [],
  } satisfies Readonly<Record<JobState, readonly JobState[]>>;

  it("defines a decision for every state and returns immutable transitions", () => {
    expect(Object.keys(allowedJobTransitions).sort()).toEqual([...JOB_STATES].sort());
    const original = Object.freeze({
      id: "job-1",
      state: "queued" as JobState,
      transitions: Object.freeze([]),
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const changed = transitionJobState(original, "classifying", "2026-01-01T00:00:01.000Z");

    expect(changed).not.toBe(original);
    expect(original.state).toBe("queued");
    expect(changed.state).toBe("classifying");
    expect(changed.transitions).toEqual([
      {
        from: "queued",
        to: "classifying",
        occurredAt: "2026-01-01T00:00:01.000Z",
      },
    ]);
  });

  it.each(JOB_STATES.flatMap((from) => JOB_STATES.map((to) => [from, to] as const)))(
    "exhaustively decides %s -> %s",
    (from, to) => {
      const shouldAllow = expected[from].some((allowed) => allowed === to);
      expect(allowedJobTransitions[from].some((allowed) => allowed === to)).toBe(shouldAllow);
      const apply = () =>
        transitionJobState(
          { id: "job-1", state: from, transitions: [], updatedAt: "2026-01-01T00:00:00.000Z" },
          to,
          "2026-01-01T00:00:01.000Z",
        );
      if (shouldAllow) expect(apply()).toMatchObject({ state: to });
      else expect(apply).toThrow(InvalidJobTransitionError);
    },
  );
});
