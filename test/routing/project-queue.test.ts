import { describe, expect, it } from "vitest";

import { ProjectQueueManager } from "../../src/routing/project-queue.js";

describe("ProjectQueueManager", () => {
  it("serializes work for the same real project path", async () => {
    const manager = new ProjectQueueManager(2);
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = manager.enqueue("/project", async () => {
      order.push("first-start");
      await gate;
      order.push("first-end");
    });
    const second = manager.enqueue("/project", async () => {
      order.push("second");
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(["first-start"]);
    releaseFirst?.();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });

  it("interrupts active work by abort signal", async () => {
    const manager = new ProjectQueueManager(1);
    const task = manager.enqueue("/project", async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      expect(signal.aborted).toBe(true);
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(manager.interrupt("/project")).toBe(true);
    await task;
  });
});
