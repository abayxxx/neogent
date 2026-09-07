import { describe, expect, it } from "vitest";
import { FifoQueue } from "../../../server/validation/queue.ts";

describe("FifoQueue", () => {
  it("rejects invalid limits", () => {
    expect(() => new FifoQueue(0)).toThrow(/positive/i);
    expect(() => new FifoQueue(1.5)).toThrow(/positive/i);
  });

  it("starts queued work in insertion order", async () => {
    const queue = new FifoQueue(1);
    const order: number[] = [];
    const first = queue.enqueue(
      async () => {
        order.push(1);
        return 1;
      },
      () => 0,
    );
    const second = queue.enqueue(
      async () => {
        order.push(2);
        return 2;
      },
      () => 0,
    );
    await expect(Promise.all([first.result, second.result])).resolves.toEqual([1, 2]);
    expect(order).toEqual([1, 2]);
  });
});
