import { FifoQueue } from "../validation/queue.ts";
import type { LaneHandle } from "./types.ts";

export class AgentLaneScheduler {
  readonly #coding = new FifoQueue(1);
  readonly #summary: FifoQueue;

  constructor(summaryConcurrency = 2) {
    this.#summary = new FifoQueue(summaryConcurrency);
  }

  coding<T>(task: () => Promise<T>, cancelled: () => T): LaneHandle<T> {
    return this.#coding.enqueue(task, cancelled);
  }

  summary<T>(task: () => Promise<T>, cancelled: () => T): LaneHandle<T> {
    return this.#summary.enqueue(task, cancelled);
  }
}
