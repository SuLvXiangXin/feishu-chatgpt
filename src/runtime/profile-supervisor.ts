import type { Logger } from "pino";

import {
  LarkEventConsumer,
  type EventConsumerExit,
  type EventConsumerOptions,
} from "../feishu/index.js";

export interface ProfileSupervisorOptions extends Omit<
  EventConsumerOptions,
  "onExit" | "botId"
> {
  logger: Logger;
  onHealth?: (healthy: boolean, detail: string) => void;
  minimumBackoffMs?: number;
  maximumBackoffMs?: number;
}

export class ProfileSupervisor {
  private consumer: LarkEventConsumer | undefined;
  private monitor: Promise<void> | undefined;
  private stopping = false;
  private attempts = 0;
  private delayController = new AbortController();

  public constructor(private readonly options: ProfileSupervisorOptions) {}

  public async start(): Promise<boolean> {
    if (this.monitor !== undefined) return this.consumer?.isReady === true;
    this.stopping = false;
    try {
      const consumer = await this.#startOne();
      this.monitor = this.#monitorExit(consumer);
      return true;
    } catch (error) {
      this.options.logger.error(
        { error, profile: this.options.profile },
        "Feishu profile failed initial startup; retrying in background",
      );
      this.options.onHealth?.(false, "initial startup failed; retrying");
      this.monitor = this.#retryLoop();
      return false;
    }
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    this.delayController.abort();
    await this.consumer?.stop().catch((error: unknown) => {
      this.options.logger.warn(
        { error, profile: this.options.profile },
        "Feishu profile did not stop cleanly",
      );
    });
    await this.monitor;
    this.consumer = undefined;
    this.monitor = undefined;
  }

  async #startOne(): Promise<LarkEventConsumer> {
    let exit: EventConsumerExit | undefined;
    const consumer = new LarkEventConsumer({
      profile: this.options.profile,
      botId: this.options.profile,
      ...(this.options.binary === undefined
        ? {}
        : { binary: this.options.binary }),
      ...(this.options.eventKey === undefined
        ? {}
        : { eventKey: this.options.eventKey }),
      ...(this.options.readyTimeoutMs === undefined
        ? {}
        : { readyTimeoutMs: this.options.readyTimeoutMs }),
      ...(this.options.stopTimeoutMs === undefined
        ? {}
        : { stopTimeoutMs: this.options.stopTimeoutMs }),
      onEvent: this.options.onEvent,
      ...(this.options.onDiagnostic === undefined
        ? {}
        : { onDiagnostic: this.options.onDiagnostic }),
      ...(this.options.onInvalidLine === undefined
        ? {}
        : { onInvalidLine: this.options.onInvalidLine }),
      onExit: (value) => {
        exit = value;
      },
    });
    await consumer.start();
    this.consumer = consumer;
    this.attempts = 0;
    this.options.onHealth?.(true, "ready");
    this.options.logger.info(
      { profile: this.options.profile },
      "Feishu profile is ready",
    );
    if (exit !== undefined) this.options.onHealth?.(false, "exited");
    return consumer;
  }

  async #monitorExit(consumer: LarkEventConsumer): Promise<void> {
    const exit = await consumer.waitForExit();
    if (this.stopping) return;
    this.options.onHealth?.(
      false,
      `exited (${String(exit?.code ?? exit?.signal ?? "unknown")})`,
    );
    await this.#retryLoop();
  }

  async #retryLoop(): Promise<void> {
    while (!this.stopping) {
      this.attempts += 1;
      const minimum = this.options.minimumBackoffMs ?? 1_000;
      const maximum = this.options.maximumBackoffMs ?? 30_000;
      const backoff = Math.min(
        maximum,
        minimum * 2 ** Math.min(this.attempts - 1, 10),
      );
      this.delayController = new AbortController();
      await abortableDelay(backoff, this.delayController.signal);
      if (this.stopping) return;
      try {
        const consumer = await this.#startOne();
        await this.#monitorExit(consumer);
        return;
      } catch (error) {
        this.options.logger.error(
          { error, profile: this.options.profile, retryInMs: backoff },
          "Feishu profile restart failed",
        );
        this.options.onHealth?.(false, "restart failed; retrying");
      }
    }
  }
}

async function abortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, milliseconds);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
