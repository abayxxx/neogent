import { describe, expect, it } from "vitest";
import { decideAction } from "../../../server/jobs/policy.ts";
import {
  ACTION_TYPES,
  type ActionType,
  AUTOMATION_POLICY_DEFAULTS,
  type AutomationPolicy,
} from "../../../shared/contracts.ts";

const enabled: AutomationPolicy = {
  autoCommit: true,
  autoPush: true,
  autoCreatePullRequest: true,
  autoCommentJira: true,
  autoTransitionJira: true,
};

describe("ordered action policy", () => {
  it.each(ACTION_TYPES)("fails closed for disabled %s automation", (action) => {
    expect(decideAction(action, [], AUTOMATION_POLICY_DEFAULTS)).toEqual({
      allowed: false,
      reason: "automation_disabled",
    });
  });

  it.each([
    ["commit", []],
    ["push", ["commit"]],
    ["create_pull_request", ["commit", "push"]],
    ["comment_jira", ["commit", "push", "create_pull_request"]],
    ["transition_jira", ["commit", "push", "create_pull_request", "comment_jira"]],
  ] satisfies readonly (readonly [ActionType, readonly ActionType[]])[])(
    "allows %s only after its ordered dependencies",
    (action, completed) => {
      expect(decideAction(action, completed, enabled)).toEqual({ allowed: true });
      if (completed.length > 0) {
        expect(decideAction(action, completed.slice(1), enabled)).toEqual({
          allowed: false,
          reason: "missing_dependency",
          missing: completed[0],
        });
      }
    },
  );

  it("rejects unknown actions and out-of-order histories", () => {
    expect(decideAction("deploy", [], enabled)).toEqual({
      allowed: false,
      reason: "unknown_action",
    });
    expect(decideAction("create_pull_request", ["push", "commit"], enabled)).toEqual({
      allowed: false,
      reason: "dependency_order",
    });
    expect(decideAction("commit", ["commit"], enabled)).toEqual({
      allowed: false,
      reason: "dependency_order",
    });
  });
});
