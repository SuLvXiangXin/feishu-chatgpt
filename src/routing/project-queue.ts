import { BridgeError } from "../errors.js";

export interface QueueSnapshot {
  key: string;
  running: boolean;
  pending: number;
  startedAt?: number;
}

interface QueueState {
  tail: Promise<void>;
  pending: number;
  running: boolean;
  startedAt?: number;
  activeController?: AbortController;
}

class Semaphore {
  readonly #waiters: Array<() => void> = [];
  #available: number;

  public constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new BridgeError(
        "CONFIG_CONCURRENCY",
        "Global concurrency must be a positive integer",
      );
    }
    this.#available = capacity;
  }

  public async acquire(): Promise<() => void> {
    if (this.#available > 0) {
      this.#available -= 1;
    } else {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const waiter = this.#waiters.shift();
      if (waiter === undefined) this.#available += 1;
      else waiter();
    };
  }
}

export class ProjectQueueManager {
  readonly #queues = new Map<string, QueueState>();
  readonly #semaphore: Semaphore;

  public constructor(maxGlobalConcurrency: number) {
    this.#semaphore = new Semaphore(maxGlobalConcurrency);
  }

  public enqueue<T>(
    key: string,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const queue = this.#queues.get(key) ?? {
      tail: Promise.resolve(),
      pending: 0,
      running: false,
    };
    this.#queues.set(key, queue);
    queue.pending += 1;

    const result = queue.tail.then(async () => {
      queue.pending -= 1;
      queue.running = true;
      queue.startedAt = Date.now();
      const controller = new AbortController();
      queue.activeController = controller;
      const release = await this.#semaphore.acquire();
      try {
        return await task(controller.signal);
      } finally {
        release();
        queue.running = false;
        delete queue.startedAt;
        delete queue.activeController;
      }
    });

    queue.tail = result.then(
      () => undefined,
      () => undefined,
    );
    void queue.tail.then(() => {
      if (!queue.running && queue.pending === 0) this.#queues.delete(key);
    });
    return result;
  }

  public interrupt(key: string): boolean {
    const controller = this.#queues.get(key)?.activeController;
    if (controller === undefined) return false;
    controller.abort();
    return true;
  }

  public snapshot(key?: string): QueueSnapshot[] {
    const values = [...this.#queues.entries()]
      .filter(([candidate]) => key === undefined || candidate === key)
      .map(([queueKey, state]): QueueSnapshot => {
        const snapshot: QueueSnapshot = {
          key: queueKey,
          running: state.running,
          pending: state.pending,
        };
        if (state.startedAt !== undefined) snapshot.startedAt = state.startedAt;
        return snapshot;
      });
    return values;
  }
}
