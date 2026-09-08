import { describe, expect, it, vi } from "vitest";
import { EventBuffer } from "../../../server/orchestration/events.ts";

describe("orchestration event buffer", () => {
  it("bounds retained events, resumes after a cursor, and unsubscribes", () => {
    const buffer = new EventBuffer(2);
    const listener = vi.fn();
    const unsubscribe = buffer.subscribe(listener);
    const first = buffer.publish("job_updated", { state: "queued" });
    const second = buffer.publish("job_updated", { state: "running" });
    const third = buffer.publish("job_updated", { state: "completed" });
    expect(buffer.after()).toEqual([second, third]);
    expect(buffer.after(second.id)).toEqual([third]);
    expect(buffer.after(first.id)).toEqual([]);
    unsubscribe();
    buffer.publish("error", { message: "late" });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("rejects invalid buffer sizes", () => {
    expect(() => new EventBuffer(0)).toThrow(RangeError);
    expect(() => new EventBuffer(10_001)).toThrow(RangeError);
  });
});
