import {
  ACTION_DEPENDENCIES,
  ACTION_TYPES,
  type ActionType,
  type AutomationPolicy,
} from "../../shared/contracts.ts";

export type ActionDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason:
        | "unknown_action"
        | "automation_disabled"
        | "missing_dependency"
        | "dependency_order";
      readonly missing?: ActionType;
    };

const toggleForAction = Object.freeze({
  commit: "autoCommit",
  push: "autoPush",
  create_pull_request: "autoCreatePullRequest",
  comment_jira: "autoCommentJira",
  transition_jira: "autoTransitionJira",
} satisfies Readonly<Record<ActionType, keyof AutomationPolicy>>);

function isActionType(value: string): value is ActionType {
  return ACTION_TYPES.some((action) => action === value);
}

export function decideAction(
  action: string,
  completed: readonly ActionType[],
  policy: AutomationPolicy,
): ActionDecision {
  if (!isActionType(action)) return { allowed: false, reason: "unknown_action" };
  if (!policy[toggleForAction[action]]) return { allowed: false, reason: "automation_disabled" };

  const dependencies = ACTION_DEPENDENCIES[action];
  for (const dependency of dependencies) {
    if (!completed.includes(dependency)) {
      return { allowed: false, reason: "missing_dependency", missing: dependency };
    }
  }
  if (
    completed.length !== dependencies.length ||
    dependencies.some((dependency, index) => completed[index] !== dependency)
  ) {
    return { allowed: false, reason: "dependency_order" };
  }
  return { allowed: true };
}
