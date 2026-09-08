import { describe, expect, it } from "vitest";
import { planNextAction } from "../../../server/orchestration/action-chain.ts";
import { AUTOMATION_POLICY_DEFAULTS } from "../../../shared/contracts.ts";

describe("protected action chain", () => {
  it("pauses at the first manual prerequisite even when downstream actions are automatic", () => {
    expect(
      planNextAction([], {
        ...AUTOMATION_POLICY_DEFAULTS,
        autoPush: true,
        autoCreatePullRequest: true,
      }),
    ).toEqual({ state: "manual", action: "commit" });
  });

  it("advances in the fixed order and completes only after every action", () => {
    const automatic = {
      autoCommit: true,
      autoPush: true,
      autoCreatePullRequest: true,
      autoCommentJira: true,
      autoTransitionJira: true,
    };
    expect(planNextAction([], automatic)).toEqual({ state: "automatic", action: "commit" });
    expect(planNextAction(["commit"], automatic)).toEqual({ state: "automatic", action: "push" });
    expect(
      planNextAction(
        ["commit", "push", "create_pull_request", "comment_jira", "transition_jira"],
        automatic,
      ),
    ).toEqual({ state: "complete" });
  });
});
