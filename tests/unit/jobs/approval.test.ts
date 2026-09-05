import { describe, expect, it } from "vitest";
import {
  ApprovalMismatchError,
  canonicalApprovalDigest,
  validateApprovalBinding,
} from "../../../server/jobs/approval.ts";

const binding = {
  jobId: "job-1",
  requestId: "request-1",
  action: "commit" as const,
  target: "refs/heads/fix/app-1",
  payload: { message: "fix: importer", paths: ["src/a.ts"] },
  worktreeHead: "abc123",
};

describe("approval bindings", () => {
  it("produces a canonical SHA-256 digest over every binding field", () => {
    const digest = canonicalApprovalDigest(binding);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(
      canonicalApprovalDigest({
        ...binding,
        payload: { paths: ["src/a.ts"], message: "fix: importer" },
      }),
    ).toBe(digest);
    for (const changed of [
      { ...binding, jobId: "job-2" },
      { ...binding, requestId: "request-2" },
      { ...binding, action: "push" as const },
      { ...binding, target: "other" },
      { ...binding, payload: { ...binding.payload, message: "changed" } },
      { ...binding, worktreeHead: "def456" },
    ]) {
      expect(canonicalApprovalDigest(changed)).not.toBe(digest);
    }
  });

  it("rejects stale bindings and consumed approvals", () => {
    const approval = {
      id: "approval-1",
      ...binding,
      payloadDigest: canonicalApprovalDigest(binding),
      status: "approved" as const,
      requestedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(validateApprovalBinding(approval, binding)).toBeUndefined();
    expect(() =>
      validateApprovalBinding(approval, { ...binding, worktreeHead: "new-head" }),
    ).toThrow(ApprovalMismatchError);
    expect(() => validateApprovalBinding({ ...approval, status: "consumed" }, binding)).toThrow(
      ApprovalMismatchError,
    );
  });

  it("canonicalizes every JSON primitive and rejects non-finite numbers", () => {
    expect(
      canonicalApprovalDigest({
        ...binding,
        payload: [null, true, false, 0, "value", { z: 1, a: 2 }],
      }),
    ).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(() => canonicalApprovalDigest({ ...binding, payload: Number.NaN })).toThrow(
      "non-finite",
    );
  });
});
