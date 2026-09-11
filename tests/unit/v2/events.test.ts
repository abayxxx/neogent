import { describe, expect, it } from "vitest";
import {
  AgentCancellationError,
  type AgentEvent,
  AgentEventHub,
} from "../../../server/v2/events.ts";

describe("v2 Provider-neutral Events", () => {
  it("subscribes and receives progress and completion events", () => {
    const hub = new AgentEventHub();
    const received: AgentEvent[] = [];

    const unsubscribe = hub.subscribe((e) => received.push(e));
    hub.progress("Scanning repo...");
    hub.complete("Task finished successfully", "diff --git a/foo.ts b/foo.ts");

    expect(received).toHaveLength(2);
    expect(received[0].type).toBe("progress");
    expect((received[0] as { message: string }).message).toBe("Scanning repo...");
    expect(received[1].type).toBe("completion");
    expect((received[1] as { patchPreview: string }).patchPreview).toContain("diff --git");

    unsubscribe();
    hub.progress("After unsubscribe");
    expect(received).toHaveLength(2);
  });

  it("handles interactive question and answer cycle", async () => {
    const hub = new AgentEventHub();
    const received: AgentEvent[] = [];
    hub.subscribe((e) => received.push(e));

    const askPromise = hub.askQuestion("Which auth method should be used?", ["JWT", "Session"]);
    expect(hub.hasPendingQuestion()).toBe(true);
    const pending = hub.getPendingQuestion();
    expect(pending?.prompt).toBe("Which auth method should be used?");
    expect(pending?.options).toEqual(["JWT", "Session"]);

    // User answers
    if (!pending) throw new Error("Expected pending question");
    hub.answerQuestion(pending.questionId, "JWT");
    const answer = await askPromise;

    expect(answer).toBe("JWT");
    expect(hub.hasPendingQuestion()).toBe(false);
    expect(received.some((e) => e.type === "question")).toBe(true);
    expect(received.some((e) => e.type === "answer")).toBe(true);
  });

  it("allows answering current question without explicit question ID", async () => {
    const hub = new AgentEventHub();
    const askPromise = hub.askQuestion("Proceed with migration?");
    expect(hub.answerCurrentQuestion("yes")).toBe(true);
    const answer = await askPromise;
    expect(answer).toBe("yes");
  });

  it("rejects pending question on cancellation", async () => {
    const hub = new AgentEventHub();
    const askPromise = hub.askQuestion("Waiting for input...");
    hub.cancel("User aborted run");

    await expect(askPromise).rejects.toThrow(AgentCancellationError);
    expect(hub.hasPendingQuestion()).toBe(false);

    // Subsequent questions reject immediately
    await expect(hub.askQuestion("Another question?")).rejects.toThrow(AgentCancellationError);
  });

  it("aborts question when AbortSignal triggers", async () => {
    const hub = new AgentEventHub();
    const controller = new AbortController();

    const askPromise = hub.askQuestion("Need confirmation", undefined, controller.signal);
    controller.abort();

    await expect(askPromise).rejects.toThrow(AgentCancellationError);
    expect(hub.hasPendingQuestion()).toBe(false);
  });

  it("prevents asking concurrent questions", async () => {
    const hub = new AgentEventHub();
    void hub.askQuestion("Question 1");
    await expect(hub.askQuestion("Question 2")).rejects.toThrow(
      "Another question is already pending user answer.",
    );
  });

  it("handles failure events and error boundaries", () => {
    const hub = new AgentEventHub();
    const received: AgentEvent[] = [];
    hub.subscribe((e) => received.push(e));

    hub.fail("Compilation failed", true);
    expect(received).toHaveLength(1);
    expect(received[0].type).toBe("failure");
    expect((received[0] as { error: string }).error).toBe("Compilation failed");

    expect(hub.answerCurrentQuestion("ans")).toBe(false);
    expect(() => hub.answerQuestion("random-id", "ans")).toThrow(/No pending question with id/);
  });
});
