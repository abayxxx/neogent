import { describe, expect, it } from "vitest";
import {
  createClaudeRunner,
  createCodexRunner,
  DirectApiRunner,
  StructuredCliRunner,
} from "../../../server/agents/index.ts";

const transport = {
  async *run() {
    yield { type: "result", message: "ok" };
  },
};

describe("agent runner bounds", () => {
  it("rejects invalid process and API bounds", () => {
    expect(
      () =>
        new StructuredCliRunner({
          executable: "/bin/false",
          argv: [],
          timeoutMs: 0,
          outputBytes: 1,
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new StructuredCliRunner({
          executable: "/bin/false",
          argv: [],
          timeoutMs: 1,
          outputBytes: 0,
        }),
    ).toThrow(RangeError);
    expect(() => new DirectApiRunner(transport, 0)).toThrow(RangeError);
    expect(() => new DirectApiRunner(transport, 1, 0)).toThrow(RangeError);
  });

  it("constructs default and explicitly bounded adapters", () => {
    expect(createClaudeRunner({ executable: "/bin/false" })).toBeInstanceOf(StructuredCliRunner);
    expect(
      createClaudeRunner({ executable: "/bin/false", timeoutMs: 1, outputBytes: 1 }),
    ).toBeInstanceOf(StructuredCliRunner);
    expect(() => createCodexRunner({ executable: "/bin/false", worktree: "relative" })).toThrow(
      "absolute canonical",
    );
    expect(
      createCodexRunner({
        executable: "/bin/false",
        worktree: "/tmp",
        timeoutMs: 1,
        outputBytes: 1,
      }),
    ).toBeInstanceOf(StructuredCliRunner);
  });
});
