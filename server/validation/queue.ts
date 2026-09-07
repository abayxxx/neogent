interface QueueItem<T> {
  readonly run: () => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
  readonly cancelled: () => T;
  state: "queued" | "running" | "settled";
}

export interface QueueHandle<T> {
  readonly result: Promise<T>;
  cancel(): boolean;
}

export class FifoQueue {
  readonly #limit: number;
  #active = 0;
  readonly #items: QueueItem<unknown>[] = [];

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError("Concurrency must be a positive integer.");
    this.#limit = limit;
  }

  enqueue<T>(run: () => Promise<T>, cancelled: () => T): QueueHandle<T> {
    const callbacks = {} as {
      resolve: (value: T) => void;
      reject: (error: unknown) => void;
    };
    const result = new Promise<T>((resolve, reject) => {
      callbacks.resolve = resolve;
      callbacks.reject = reject;
    });
    const item: QueueItem<T> = {
      run,
      resolve: callbacks.resolve,
      reject: callbacks.reject,
      cancelled,
      state: "queued",
    };
    this.#items.push(item as QueueItem<unknown>);
    this.#drain();
    return {
      result,
      cancel: () => {
        if (item.state !== "queued") return false;
        item.state = "settled";
        item.resolve(item.cancelled());
        return true;
      },
    };
  }

  #drain(): void {
    while (this.#active < this.#limit) {
      const item = this.#items.shift();
      if (!item) return;
      if (item.state !== "queued") continue;
      item.state = "running";
      this.#active += 1;
      item
        .run()
        .then(item.resolve, item.reject)
        .finally(() => {
          item.state = "settled";
          this.#active -= 1;
          this.#drain();
        });
    }
  }
}
