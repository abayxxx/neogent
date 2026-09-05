import { createHash } from "node:crypto";
import type { ActionApproval, ActionType } from "../../shared/contracts.ts";

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export interface ApprovalBinding {
  readonly jobId: string;
  readonly requestId: string;
  readonly action: ActionType;
  readonly target: string;
  readonly payload: JsonValue;
  readonly worktreeHead: string;
}

export interface BoundActionApproval extends ActionApproval {
  readonly requestId: string;
}

export class ApprovalMismatchError extends Error {
  constructor(message = "Approval is stale or does not match the exact requested action.") {
    super(message);
    this.name = "ApprovalMismatchError";
  }
}

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("Approval payload contains a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

export function canonicalApprovalDigest(binding: ApprovalBinding): string {
  const canonical = canonicalJson({
    action: binding.action,
    jobId: binding.jobId,
    payload: binding.payload,
    requestId: binding.requestId,
    schema: "neogent.action-approval.v1",
    target: binding.target,
    worktreeHead: binding.worktreeHead,
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function validateApprovalBinding(
  approval: BoundActionApproval,
  binding: ApprovalBinding,
): void {
  if (approval.status !== "approved") {
    throw new ApprovalMismatchError("Approval is not approved or has already been consumed.");
  }
  if (
    approval.jobId !== binding.jobId ||
    approval.requestId !== binding.requestId ||
    approval.action !== binding.action ||
    approval.target !== binding.target ||
    approval.worktreeHead !== binding.worktreeHead ||
    approval.payloadDigest !== canonicalApprovalDigest(binding)
  ) {
    throw new ApprovalMismatchError();
  }
}
