import { randomUUID } from "node:crypto";

export const ORCHESTRATION_EVENT_TYPES = [
  "connection_status",
  "inbox_refreshed",
  "job_updated",
  "approval_updated",
  "action_updated",
  "summary_progress",
  "error",
] as const;
export type OrchestrationEventType = (typeof ORCHESTRATION_EVENT_TYPES)[number];

export interface OrchestrationEvent {
  readonly id: string;
  readonly type: OrchestrationEventType;
  readonly occurredAt: string;
  readonly data: unknown;
}

export class EventBuffer {
  readonly #maximum: number;
  #events: readonly OrchestrationEvent[] = [];
  #listeners = new Set<(event: OrchestrationEvent) => void>();

  constructor(maximum = 256) {
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 10_000) {
      throw new RangeError("Event buffer size is invalid.");
    }
    this.#maximum = maximum;
  }

  publish(type: OrchestrationEventType, data: unknown): OrchestrationEvent {
    const event = Object.freeze({
      id: randomUUID(),
      type,
      occurredAt: new Date().toISOString(),
      data: structuredClone(data),
    });
    this.#events = Object.freeze([...this.#events, event].slice(-this.#maximum));
    for (const listener of this.#listeners) listener(event);
    return event;
  }

  after(cursor?: string): readonly OrchestrationEvent[] {
    if (cursor === undefined) return this.#events;
    const index = this.#events.findIndex((event) => event.id === cursor);
    return index < 0 ? [] : this.#events.slice(index + 1);
  }

  subscribe(listener: (event: OrchestrationEvent) => void): () => void {
    if (this.#listeners.size >= 32) throw new Error("Too many event subscribers.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
