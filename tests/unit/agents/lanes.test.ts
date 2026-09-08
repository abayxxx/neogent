import { describe, expect, it } from "vitest";
import { AgentLaneScheduler } from "../../../server/agents/index.ts";

function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let complete = () => undefined;
  const promise = new Promise<void>((resolve) => {
    complete = resolve;
  });
  return { promise, resolve: complete };
}

describe("AgentLaneScheduler", () => {
  it("runs coding work FIFO one at a time while summaries run concurrently", async () => {
    const scheduler = new AgentLaneScheduler(2);
    const firstGate = deferred();
    const order: string[] = [];
    const first = scheduler.coding(
      async () => {
        order.push("coding-1-start");
        await firstGate.promise;
        order.push("coding-1-end");
        return 1;
      },
      () => -1,
    );
    const second = scheduler.coding(
      async () => {
        order.push("coding-2");
        return 2;
      },
      () => -1,
    );
    const summary = scheduler.summary(
      async () => {
        order.push("summary");
        return 3;
      },
      () => -1,
    );

    expect(await summary.result).toBe(3);
    expect(order).toEqual(["coding-1-start", "summary"]);
    firstGate.resolve();
    expect(await Promise.all([first.result, second.result])).toEqual([1, 2]);
    expect(order).toEqual(["coding-1-start", "summary", "coding-1-end", "coding-2"]);
  });
});
