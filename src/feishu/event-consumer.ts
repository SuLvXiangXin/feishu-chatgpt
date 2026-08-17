import type {
  ChildProcessWithoutNullStreams,
  SpawnOptionsWithoutStdio,
} from "node:child_process";
import { spawn } from "node:child_process";

import { BridgeError } from "../errors.js";
import { resolveSpawnCommand } from "../platform/command.js";

const DEFAULT_EVENT_KEY = "im.message.receive_v1";

export type EventProcess = Pick<
  ChildProcessWithoutNullStreams,
  "stdin" | "stdout" | "stderr" | "once" | "kill"
>;

export type EventProcessSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => EventProcess;

export interface EventConsumerExit {
  profile: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  expected: boolean;
  shouldRestart: boolean;
}

export interface EventConsumerOptions {
  profile: string;
  botId: string;
  binary?: string;
  eventKey?: string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
  onEvent: (event: unknown) => void | Promise<void>;
  onInvalidLine?: (line: string, error: unknown) => void;
  onDiagnostic?: (line: string) => void;
  onExit?: (exit: EventConsumerExit) => void;
}

export class LarkEventConsumer {
  private readonly spawnProcess: EventProcessSpawner;
  private child: EventProcess | undefined;
  private ready = false;
  private stopping = false;
  private stdoutRemainder = "";
  private stderrRemainder = "";
  private pendingStdout: string[] = [];
  private exitPromise: Promise<EventConsumerExit> | undefined;
  private resolveExit: ((exit: EventConsumerExit) => void) | undefined;

  public constructor(
    private readonly options: EventConsumerOptions,
    dependencies: { spawn?: EventProcessSpawner } = {},
  ) {
    this.spawnProcess = dependencies.spawn ?? defaultSpawn;
  }

  public get isReady(): boolean {
    return this.ready;
  }

  public async start(): Promise<void> {
    if (this.child !== undefined) {
      throw new BridgeError(
        "FEISHU_EVENT_ALREADY_STARTED",
        `event consumer for profile ${this.options.profile} is already started`,
      );
    }

    this.ready = false;
    this.stopping = false;
    this.stdoutRemainder = "";
    this.stderrRemainder = "";
    this.pendingStdout = [];

    const child = this.spawnProcess(
      this.options.binary ?? "lark-cli",
      [
        "--profile",
        this.options.profile,
        "event",
        "consume",
        this.options.eventKey ?? DEFAULT_EVENT_KEY,
        "--as",
        "bot",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    this.child = child;
    this.exitPromise = new Promise<EventConsumerExit>((resolve) => {
      this.resolveExit = resolve;
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new BridgeError(
            "FEISHU_EVENT_READY_TIMEOUT",
            `event consumer for profile ${this.options.profile} did not become ready`,
          ),
        );
      }, this.options.readyTimeoutMs ?? 10_000);

      const becomeReady = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.ready = true;
        resolve();
        const buffered = this.pendingStdout;
        this.pendingStdout = [];
        for (const line of buffered) this.handleEventLine(line);
      };

      child.stdout.on("data", (chunk: string | Buffer) => {
        this.handleStdout(String(chunk));
      });
      child.stderr.on("data", (chunk: string | Buffer) => {
        const lines = this.takeLines("stderr", String(chunk));
        for (const line of lines) {
          this.options.onDiagnostic?.(line);
          if (line.trim() === this.readyMarker()) becomeReady();
        }
      });
      child.once("error", (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(
            new BridgeError(
              "FEISHU_EVENT_START_FAILED",
              `event consumer for profile ${this.options.profile} failed to start`,
              error,
            ),
          );
        }
      });
      child.once("close", (code, signal) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(
            new BridgeError(
              "FEISHU_EVENT_EXITED_BEFORE_READY",
              `event consumer for profile ${this.options.profile} exited before ready (code ${String(code)})`,
            ),
          );
        }
        this.handleClose(code, signal);
      });
    });

    try {
      await readyPromise;
    } catch (error) {
      await this.stopAfterStartFailure();
      throw error;
    }
  }

  public async stop(): Promise<EventConsumerExit | undefined> {
    const child = this.child;
    const exitPromise = this.exitPromise;
    if (child === undefined || exitPromise === undefined) return undefined;

    this.stopping = true;
    if (!child.stdin.destroyed) child.stdin.end();

    const first = await settleWithin(
      exitPromise,
      this.options.stopTimeoutMs ?? 3_000,
    );
    if (first !== undefined) return first;

    child.kill("SIGTERM");
    const second = await settleWithin(
      exitPromise,
      this.options.stopTimeoutMs ?? 3_000,
    );
    if (second !== undefined) return second;

    throw new BridgeError(
      "FEISHU_EVENT_STOP_TIMEOUT",
      `event consumer for profile ${this.options.profile} did not stop after SIGTERM`,
    );
  }

  public async waitForExit(): Promise<EventConsumerExit | undefined> {
    return await this.exitPromise;
  }

  private readyMarker(): string {
    return `[event] ready event_key=${this.options.eventKey ?? DEFAULT_EVENT_KEY}`;
  }

  private handleStdout(chunk: string): void {
    const lines = this.takeLines("stdout", chunk);
    for (const line of lines) {
      if (this.ready) this.handleEventLine(line);
      else this.pendingStdout.push(line);
    }
  }

  private handleEventLine(line: string): void {
    if (line.trim().length === 0) return;
    try {
      const value = JSON.parse(line) as unknown;
      Promise.resolve(this.options.onEvent(value)).catch((error: unknown) => {
        this.options.onInvalidLine?.(line, error);
      });
    } catch (error) {
      this.options.onInvalidLine?.(line, error);
    }
  }

  private takeLines(stream: "stdout" | "stderr", chunk: string): string[] {
    const current =
      stream === "stdout" ? this.stdoutRemainder : this.stderrRemainder;
    const parts = `${current}${chunk}`.split(/\r?\n/u);
    const remainder = parts.pop() ?? "";
    if (stream === "stdout") this.stdoutRemainder = remainder;
    else this.stderrRemainder = remainder;
    return parts;
  }

  private handleClose(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.stderrRemainder.length > 0) {
      this.options.onDiagnostic?.(this.stderrRemainder);
      this.stderrRemainder = "";
    }
    if (this.stdoutRemainder.trim().length > 0) {
      if (this.ready) this.handleEventLine(this.stdoutRemainder);
      else this.pendingStdout.push(this.stdoutRemainder);
      this.stdoutRemainder = "";
    }

    const exit: EventConsumerExit = {
      profile: this.options.profile,
      code,
      signal,
      expected: this.stopping,
      shouldRestart: !this.stopping,
    };
    this.ready = false;
    this.child = undefined;
    this.options.onExit?.(exit);
    this.resolveExit?.(exit);
    this.resolveExit = undefined;
  }

  private async stopAfterStartFailure(): Promise<void> {
    if (this.child === undefined) return;
    this.stopping = true;
    if (!this.child.stdin.destroyed) this.child.stdin.end();
    const exit = await settleWithin(this.exitPromise, 100);
    if (exit === undefined && this.child !== undefined)
      this.child.kill("SIGTERM");
  }
}

const defaultSpawn: EventProcessSpawner = (command, args, options) => {
  const resolved = resolveSpawnCommand(command, args);
  return spawn(resolved.command, resolved.args, {
    ...options,
    windowsHide: true,
  });
};

async function settleWithin<T>(
  promise: Promise<T> | undefined,
  timeoutMs: number,
): Promise<T | undefined> {
  if (promise === undefined) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  const result = await Promise.race([promise, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  return result;
}
