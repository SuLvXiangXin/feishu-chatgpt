import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import {
  LarkEventConsumer,
  type EventProcess,
  type EventProcessSpawner,
} from "../../src/feishu/event-consumer.js";

class FakeEventProcess extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly signals: (NodeJS.Signals | number | undefined)[] = [];
  public onKill?: (signal: NodeJS.Signals | number | undefined) => void;

  public kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    this.onKill?.(signal);
    return true;
  }

  public close(
    code: number | null,
    signal: NodeJS.Signals | null = null,
  ): void {
    this.emit("close", code, signal);
  }
}

function harness() {
  const process = new FakeEventProcess();
  const calls: { command: string; args: readonly string[] }[] = [];
  const spawn: EventProcessSpawner = (command, args) => {
    calls.push({ command, args: [...args] });
    return process as unknown as EventProcess;
  };
  return { process, calls, spawn };
}

describe("LarkEventConsumer", () => {
  it("waits for the exact ready marker, keeps stdin open, then parses NDJSON", async () => {
    const test = harness();
    const events: unknown[] = [];
    const consumer = new LarkEventConsumer(
      {
        profile: "main",
        botId: "bot",
        readyTimeoutMs: 500,
        onEvent: (event) => {
          events.push(event);
        },
      },
      { spawn: test.spawn },
    );

    const starting = consumer.start();
    test.process.stdout.write('{"event_id":"before-ready"}\n');
    await Promise.resolve();
    expect(events).toEqual([]);
    expect(test.process.stdin.writableEnded).toBe(false);
    test.process.stderr.write(
      "prefix [event] ready event_key=im.message.receive_v1 suffix\n",
    );
    await Promise.resolve();
    expect(consumer.isReady).toBe(false);
    test.process.stderr.write(
      "[event] ready event_key=im.message.receive_v1\n",
    );
    await starting;
    expect(consumer.isReady).toBe(true);
    expect(events).toEqual([{ event_id: "before-ready" }]);
    expect(test.calls).toEqual([
      {
        command: "lark-cli",
        args: [
          "--profile",
          "main",
          "event",
          "consume",
          "im.message.receive_v1",
          "--as",
          "bot",
        ],
      },
    ]);

    test.process.stdin.once("finish", () => test.process.close(0));
    await expect(consumer.stop()).resolves.toMatchObject({
      expected: true,
      shouldRestart: false,
    });
  });

  it("handles fragmented lines and reports invalid NDJSON without stopping", async () => {
    const test = harness();
    const events: unknown[] = [];
    const invalid: string[] = [];
    const consumer = new LarkEventConsumer(
      {
        profile: "main",
        botId: "bot",
        readyTimeoutMs: 500,
        onEvent: (event) => {
          events.push(event);
        },
        onInvalidLine: (line) => invalid.push(line),
      },
      { spawn: test.spawn },
    );
    const starting = consumer.start();
    test.process.stderr.write(
      "[event] ready event_key=im.message.receive_v1\n",
    );
    await starting;

    test.process.stdout.write('{"event_id":');
    test.process.stdout.write('"evt"}\nnot-json\n');
    expect(events).toEqual([{ event_id: "evt" }]);
    expect(invalid).toEqual(["not-json"]);

    test.process.stdin.once("finish", () => test.process.close(0));
    await consumer.stop();
  });

  it("exposes unexpected exits as restart signals", async () => {
    const test = harness();
    const exits: unknown[] = [];
    const consumer = new LarkEventConsumer(
      {
        profile: "secondary",
        botId: "bot",
        readyTimeoutMs: 500,
        onEvent: () => undefined,
        onExit: (exit) => exits.push(exit),
      },
      { spawn: test.spawn },
    );
    const starting = consumer.start();
    test.process.stderr.write(
      "[event] ready event_key=im.message.receive_v1\n",
    );
    await starting;
    test.process.close(1);

    await expect(consumer.waitForExit()).resolves.toMatchObject({
      profile: "secondary",
      code: 1,
      expected: false,
      shouldRestart: true,
    });
    expect(exits).toHaveLength(1);
    expect(consumer.isReady).toBe(false);
  });

  it("rejects when the process exits before ready", async () => {
    const test = harness();
    const consumer = new LarkEventConsumer(
      {
        profile: "broken",
        botId: "bot",
        readyTimeoutMs: 500,
        onEvent: () => undefined,
      },
      { spawn: test.spawn },
    );
    const starting = consumer.start();
    test.process.close(2);
    await expect(starting).rejects.toThrow(/exited before ready/u);
  });

  it("falls back to SIGTERM when closing stdin does not stop the process", async () => {
    const test = harness();
    const consumer = new LarkEventConsumer(
      {
        profile: "main",
        botId: "bot",
        readyTimeoutMs: 500,
        stopTimeoutMs: 5,
        onEvent: () => undefined,
      },
      { spawn: test.spawn },
    );
    const starting = consumer.start();
    test.process.stderr.write(
      "[event] ready event_key=im.message.receive_v1\n",
    );
    await starting;

    test.process.onKill = () => test.process.close(0, "SIGTERM");
    const stopping = consumer.stop();
    await stopping;
    expect(test.process.signals).toEqual(["SIGTERM"]);
    await expect(stopping).resolves.toMatchObject({ expected: true });
  });
});
