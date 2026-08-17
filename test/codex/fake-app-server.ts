import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type {
  AppServerProcess,
  SpawnAppServer,
} from "../../src/codex/process.js";
import type { JsonRpcId } from "../../src/codex/protocol.js";

export interface ClientWireMessage {
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export class FakeAppServerProcess
  extends EventEmitter
  implements AppServerProcess
{
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly messages: ClientWireMessage[] = [];
  public readonly stdin: Writable;
  public exitCode: number | null = null;
  public killed = false;
  public onMessage: ((message: ClientWireMessage) => void) | undefined;
  public exitOnStdinEnd = true;
  private inputBuffer = "";

  public constructor() {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.consume(String(chunk));
        callback();
      },
      final: (callback) => {
        callback();
        if (this.exitOnStdinEnd) queueMicrotask(() => this.exit(0, null));
      },
    });
  }

  public serverSend(message: unknown): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  public serverSendRaw(line: string): void {
    this.stdout.write(`${line}\n`);
  }

  public respond(id: JsonRpcId, result: unknown): void {
    this.serverSend({ id, result });
  }

  public respondError(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    this.serverSend({
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  }

  public kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.killed) return false;
    this.killed = true;
    queueMicrotask(() => this.exit(null, signal));
    return true;
  }

  public exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || (this.killed && code !== null)) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
  }

  private consume(chunk: string): void {
    this.inputBuffer += chunk;
    for (;;) {
      const newline = this.inputBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.inputBuffer.slice(0, newline);
      this.inputBuffer = this.inputBuffer.slice(newline + 1);
      if (line === "") continue;
      const message = JSON.parse(line) as ClientWireMessage;
      this.messages.push(message);
      this.onMessage?.(message);
    }
  }
}

export function fakeSpawner(
  process: FakeAppServerProcess,
  capture?: {
    command?: string;
    args?: readonly string[];
    options?: unknown;
  },
): SpawnAppServer {
  return (command, args, options) => {
    if (capture !== undefined) {
      capture.command = command;
      capture.args = args;
      capture.options = options;
    }
    return process;
  };
}

export function installInitializeResponder(
  process: FakeAppServerProcess,
): void {
  process.onMessage = (message) => {
    if (message.method === "initialize" && message.id !== undefined) {
      process.respond(message.id, {
        userAgent: "codex-test",
        platformFamily: "unix",
        platformOs: "macos",
      });
    }
  };
}

export async function waitForMessage(
  process: FakeAppServerProcess,
  predicate: (message: ClientWireMessage) => boolean,
): Promise<ClientWireMessage> {
  const existing = process.messages.find(predicate);
  if (existing !== undefined) return existing;
  return new Promise((resolve) => {
    const previous = process.onMessage;
    process.onMessage = (message) => {
      previous?.(message);
      if (predicate(message)) resolve(message);
    };
  });
}
