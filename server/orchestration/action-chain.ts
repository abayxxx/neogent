import { ACTION_TYPES, type ActionType, type AutomationPolicy } from "../../shared/contracts.ts";
import { decideAction } from "../jobs/policy.ts";

export type NextActionDecision =
  | { readonly state: "complete" }
  | { readonly state: "automatic"; readonly action: ActionType }
  | { readonly state: "manual"; readonly action: ActionType };

/**
 * Selects only the first incomplete action. This deliberately prevents a
 * downstream automatic toggle from skipping a manual prerequisite.
 */
export function planNextAction(
  completed: readonly ActionType[],
  policy: AutomationPolicy,
): NextActionDecision {
  const action = ACTION_TYPES.find((candidate) => !completed.includes(candidate));
  if (action === undefined) return { state: "complete" };
  const decision = decideAction(action, completed, policy);
  return decision.allowed ? { state: "automatic", action } : { state: "manual", action };
}
