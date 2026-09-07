import type { ApprovalBinding } from "../jobs/approval.ts";
import { canonicalApprovalDigest } from "../jobs/approval.ts";
import { consumeDurableApprovalReceipt } from "../jobs/job-store.ts";

/** A process-local capability. It cannot be serialized, recreated from JSON, or reused for another action. */
declare const protectedActionAuthorizationBrand: unique symbol;
export interface ProtectedActionAuthorization {
  readonly [protectedActionAuthorizationBrand]: "neogent.protected-action.v1";
}

interface AuthorizationRecord {
  readonly approvalId: string;
  readonly digest: string;
}

const authorizations = new WeakMap<object, AuthorizationRecord>();

export class ProtectedActionAuthorizationError extends Error {
  constructor(message = "The protected action authorization is invalid or stale.") {
    super(message);
    this.name = "ProtectedActionAuthorizationError";
  }
}

/**
 * Exchange a one-use receipt from JobStore.consumeApproval for a non-read-only
 * vendor capability. The receipt is minted only after the consumed state has
 * been durably committed, so process restarts cannot replay an approved record.
 * The returned value is an opaque, in-memory capability rather than a bearer
 * value that a route, browser, or persisted job can forge or replay.
 */
export function authorizeProtectedAction(
  durableConsumption: unknown,
  binding: ApprovalBinding,
): ProtectedActionAuthorization {
  let approvalId: string;
  try {
    approvalId = consumeDurableApprovalReceipt(durableConsumption, binding);
  } catch {
    throw new ProtectedActionAuthorizationError();
  }

  const capability = Object.freeze({}) as ProtectedActionAuthorization;
  authorizations.set(capability, {
    approvalId,
    digest: canonicalApprovalDigest(binding),
  });
  return capability;
}

/** Re-check a capability immediately before every protected action. */
export function isProtectedActionAuthorized(
  authorization: unknown,
  binding: ApprovalBinding,
): authorization is ProtectedActionAuthorization {
  if (authorization === null || typeof authorization !== "object") return false;
  const record = authorizations.get(authorization);
  if (record === undefined) return false;
  try {
    return record.digest === canonicalApprovalDigest(binding);
  } catch {
    return false;
  }
}

/**
 * Atomically validate and consume a one-shot authorization immediately before
 * dispatching a protected vendor request. A successful call deletes the
 * process-local capability before it returns, so a retry must obtain a new
 * durable approval instead of replaying the original authorization.
 *
 * `isProtectedActionAuthorized` is an inspection helper only. Protected
 * action consumers must call this function as their final step before the
 * side effect and must not retain or reuse the returned capability.
 */
export function consumeProtectedActionAuthorization(
  authorization: unknown,
  binding: ApprovalBinding,
): ProtectedActionAuthorization {
  if (authorization === null || typeof authorization !== "object") {
    throw new ProtectedActionAuthorizationError();
  }

  const record = authorizations.get(authorization);
  if (record === undefined) throw new ProtectedActionAuthorizationError();

  let digest: string;
  try {
    digest = canonicalApprovalDigest(binding);
  } catch {
    throw new ProtectedActionAuthorizationError();
  }
  if (record.digest !== digest) throw new ProtectedActionAuthorizationError();

  // WeakMap deletion is synchronous. There is no await between validation and
  // invalidation, so concurrent callers cannot both consume this capability.
  authorizations.delete(authorization);
  return authorization as ProtectedActionAuthorization;
}
