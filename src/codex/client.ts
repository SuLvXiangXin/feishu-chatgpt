import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { Interface as ReadLineInterface } from "node:readline";
import type { SpawnOptions } from "node:child_process";
import {
  CodexClientStateError,
  CodexProcessError,
  CodexProtocolError,
  CodexRequestTimeoutError,
  CodexRpcError,
  CodexTurnAbortedError,
  CodexTurnTimeoutError,
} from "./errors.js";
import {
  isRecord,
  isServerRequest,
  isServerResponse,
  normalizeApprovalPolicy,
  normalizeSandboxMode,
  parseWireMessage,
} from "./protocol.js";
import type {
  AgentMessageDelta,
  ApprovalRequest,
  ClientInfo,
  CodexThread,
  CodexTurn,
  InitializeCapabilities,
  InitializeResult,
  JsonRpcErrorObject,
  JsonRpcId,
  ServerNotification,
  ServerRequest,
  ServerRequestHandler,
  ThreadListOptions,
  ThreadListResult,
  ThreadResumeOptions,
  ThreadStartOptions,
  TurnCompletion,
  TurnHandle,
  TurnStartOptions,
  WireMessage,
} from "./protocol.js";
import { spawnAppServer } from "./process.js";
import type { AppServerProcess, SpawnAppServer } from "./process.js";

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

interface AgentMessageItem {
  text: string;
  phase?: string | null;
}

interface TurnTracker {
  threadId?: string;
  turnId: string;
  deltas: Map<string, string>;
  completedItems: Map<string, AgentMessageItem>;
  completion: Promise<TurnCompletion>;
  resolve: (result: TurnCompletion) => void;
  reject: (error: unknown) => void;
  settled: boolean;
  cleanupTimer?: NodeJS.Timeout;
}

export interface CodexAppServerClientOptions {
  binary?: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  clientInfo?: ClientInfo;
  capabilities?: InitializeCapabilities;
  requestTimeoutMs?: number;
  turnTimeoutMs?: number;
  closeTimeoutMs?: number;
  maxDiagnosticLineLength?: number;
  spawn?: SpawnAppServer;
  serverRequestHandler?: ServerRequestHandler;
}

export interface StartTurnOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  serverRequestHandler?: ServerRequestHandler;
}

export interface CodexDiagnostic {
  source: "stderr";
  message: string;
  truncated: boolean;
}

type ClientState = "idle" | "starting" | "ready" | "closing" | "closed";

const DEFAULT_CLIENT_INFO: ClientInfo = {
  name: "feishu_codex_bridge",
  title: "Feishu Codex Bridge",
  version: "0.1.0",
};

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

export class CodexAppServerClient extends EventEmitter {
  private readonly binary: string;
  private readonly args: readonly string[];
  private readonly cwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly clientInfo: ClientInfo;
  private readonly capabilities: InitializeCapabilities | undefined;
  private readonly requestTimeoutMs: number;
  private readonly turnTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly maxDiagnosticLineLength: number;
  private readonly spawnProcess: SpawnAppServer;
  private serverRequestHandler: ServerRequestHandler | undefined;

  private state: ClientState = "idle";
  private process: AppServerProcess | undefined;
  private lines: ReadLineInterface | undefined;
  private nextRequestId = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly turnTrackers = new Map<string, TurnTracker>();
  private readonly threadRequestHandlers = new Map<
    string,
    ServerRequestHandler
  >();
  private writeChain: Promise<void> = Promise.resolve();
  private exitPromise: Promise<void> | undefined;
  private resolveExit: (() => void) | undefined;
  private stderrBuffer = "";
  private stderrLineTruncated = false;

  public constructor(options: CodexAppServerClientOptions = {}) {
    super();
    this.binary = options.binary ?? "codex";
    this.args = options.args ?? ["app-server"];
    this.cwd = options.cwd;
    this.env = options.env;
    this.clientInfo = options.clientInfo ?? DEFAULT_CLIENT_INFO;
    this.capabilities = options.capabilities;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 10 * 60_000;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 5_000;
    this.maxDiagnosticLineLength = options.maxDiagnosticLineLength ?? 2_048;
    this.spawnProcess = options.spawn ?? spawnAppServer;
    this.serverRequestHandler = options.serverRequestHandler;
  }

  public get isReady(): boolean {
    return this.state === "ready";
  }

  public setServerRequestHandler(
    handler: ServerRequestHandler | undefined,
  ): void {
    this.serverRequestHandler = handler;
  }

  public async start(): Promise<InitializeResult> {
    if (this.state !== "idle") {
      throw new CodexClientStateError(
        `Cannot start Codex app-server client while state is ${this.state}`,
      );
    }
    this.state = "starting";

    const spawnOptions: SpawnOptions = {
      stdio: ["pipe", "pipe", "pipe"],
      ...(this.cwd === undefined ? {} : { cwd: this.cwd }),
      ...(this.env === undefined ? {} : { env: this.env }),
    };

    try {
      this.process = this.spawnProcess(this.binary, this.args, spawnOptions);
    } catch (error) {
      this.state = "closed";
      throw new CodexProcessError("Failed to spawn codex app-server", error);
    }

    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    this.process.on("error", (error) => this.handleProcessError(error));
    this.process.on("exit", (code, signal) =>
      this.handleProcessExit(code, signal),
    );
    this.lines = createInterface({
      input: this.process.stdout,
      crlfDelay: Infinity,
    });
    this.lines.on("line", (line) => this.handleLine(line));
    this.process.stderr.on("data", (chunk: Buffer | string) => {
      this.handleStderrChunk(chunk);
    });
    this.process.stderr.on("end", () => this.flushStderrLine());

    try {
      const result = await this.request<InitializeResult>(
        "initialize",
        {
          clientInfo: this.clientInfo,
          capabilities: this.capabilities ?? null,
        },
        { allowStarting: true },
      );
      await this.notify("initialized", {}, true);
      this.state = "ready";
      this.emit("ready", result);
      return result;
    } catch (error) {
      await this.closeAfterStartFailure();
      throw error;
    }
  }

  public async request<T>(
    method: string,
    params?: unknown,
    internal: { allowStarting?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    if (
      this.state !== "ready" &&
      !(internal.allowStarting === true && this.state === "starting")
    ) {
      throw new CodexClientStateError(
        `Cannot send ${method} while Codex app-server client state is ${this.state}`,
      );
    }

    const id = this.nextRequestId++;
    const timeoutMs = internal.timeoutMs ?? this.requestTimeoutMs;
    const response = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(this.requestKey(id));
        reject(new CodexRequestTimeoutError(method, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(this.requestKey(id), {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });

    try {
      await this.enqueueWrite({
        id,
        method,
        ...(params === undefined ? {} : { params }),
      });
    } catch (error) {
      const pending = this.pending.get(this.requestKey(id));
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.pending.delete(this.requestKey(id));
        pending.reject(error);
      }
    }
    return response;
  }

  public async startThread(options: ThreadStartOptions): Promise<CodexThread> {
    const response = await this.request<{ thread: CodexThread }>(
      "thread/start",
      {
        cwd: options.cwd,
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.approvalPolicy === undefined
          ? {}
          : {
              approvalPolicy: normalizeApprovalPolicy(options.approvalPolicy),
            }),
        ...(options.sandbox === undefined
          ? {}
          : { sandbox: normalizeSandboxMode(options.sandbox) }),
        ...(options.serviceName === undefined
          ? {}
          : { serviceName: options.serviceName }),
        ...(options.personality === undefined
          ? {}
          : { personality: options.personality }),
        ...(options.ephemeral === undefined
          ? {}
          : { ephemeral: options.ephemeral }),
        ...(options.skipGitRepoCheck === undefined
          ? {}
          : { config: { skip_git_repo_check: options.skipGitRepoCheck } }),
      },
    );
    return this.requireThread(response, "thread/start");
  }

  public async resumeThread(
    options: ThreadResumeOptions,
  ): Promise<CodexThread> {
    const response = await this.request<{ thread: CodexThread }>(
      "thread/resume",
      {
        threadId: options.threadId,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.approvalPolicy === undefined
          ? {}
          : {
              approvalPolicy: normalizeApprovalPolicy(options.approvalPolicy),
            }),
        ...(options.sandbox === undefined
          ? {}
          : { sandbox: normalizeSandboxMode(options.sandbox) }),
        ...(options.personality === undefined
          ? {}
          : { personality: options.personality }),
      },
    );
    return this.requireThread(response, "thread/resume");
  }

  public async listThreads(
    options: ThreadListOptions = {},
  ): Promise<ThreadListResult> {
    const result = await this.request<ThreadListResult>("thread/list", options);
    if (!isRecord(result) || !Array.isArray(result.data)) {
      throw new CodexProtocolError("thread/list returned an invalid response");
    }
    return result;
  }

  public async readThread(
    threadId: string,
    includeTurns = false,
  ): Promise<CodexThread> {
    const result = await this.request<{ thread: CodexThread }>("thread/read", {
      threadId,
      includeTurns,
    });
    return this.requireThread(result, "thread/read");
  }

  public async setThreadName(threadId: string, name: string): Promise<void> {
    await this.request("thread/name/set", { threadId, name });
  }

  public async archiveThread(threadId: string): Promise<void> {
    await this.request("thread/archive", { threadId });
  }

  public async unarchiveThread(threadId: string): Promise<CodexThread> {
    const result = await this.request<{ thread: CodexThread }>(
      "thread/unarchive",
      {
        threadId,
      },
    );
    return this.requireThread(result, "thread/unarchive");
  }

  public async startTurn(
    options: TurnStartOptions,
    runOptions: StartTurnOptions = {},
  ): Promise<TurnHandle> {
    if (runOptions.signal?.aborted === true) {
      throw new CodexTurnAbortedError(options.threadId, undefined, {
        cause: runOptions.signal.reason,
      });
    }
    if (runOptions.serverRequestHandler !== undefined) {
      if (this.threadRequestHandlers.has(options.threadId)) {
        throw new CodexClientStateError(
          `Thread ${options.threadId} already has an active server request handler`,
        );
      }
      this.threadRequestHandlers.set(
        options.threadId,
        runOptions.serverRequestHandler,
      );
    }

    let response: { turn: CodexTurn };
    try {
      response = await this.request<{ turn: CodexTurn }>("turn/start", {
        ...options,
        ...(options.approvalPolicy === undefined
          ? {}
          : {
              approvalPolicy: normalizeApprovalPolicy(options.approvalPolicy),
            }),
      });
    } catch (error) {
      this.releaseThreadRequestHandler(
        options.threadId,
        runOptions.serverRequestHandler,
      );
      throw error;
    }
    if (
      !isRecord(response) ||
      !isRecord(response.turn) ||
      typeof response.turn.id !== "string"
    ) {
      this.releaseThreadRequestHandler(
        options.threadId,
        runOptions.serverRequestHandler,
      );
      throw new CodexProtocolError("turn/start returned an invalid response");
    }
    const turn = response.turn;
    const tracker = this.getOrCreateTurnTracker(turn.id, options.threadId);
    if (tracker.cleanupTimer !== undefined) {
      clearTimeout(tracker.cleanupTimer);
      delete tracker.cleanupTimer;
    }
    const timeoutMs = runOptions.timeoutMs ?? this.turnTimeoutMs;
    let completion = this.withTurnControls(
      tracker,
      timeoutMs,
      runOptions.signal,
    );
    if (runOptions.serverRequestHandler !== undefined) {
      const handler = runOptions.serverRequestHandler;
      completion = completion.finally(() => {
        this.releaseThreadRequestHandler(options.threadId, handler);
      });
    }
    return {
      threadId: options.threadId,
      turnId: turn.id,
      turn,
      completion,
    };
  }

  public async runTurn(
    options: TurnStartOptions,
    runOptions: StartTurnOptions = {},
  ): Promise<TurnCompletion> {
    const handle = await this.startTurn(options, runOptions);
    return handle.completion;
  }

  public async steerTurn(
    threadId: string,
    expectedTurnId: string,
    input: TurnStartOptions["input"],
  ): Promise<string> {
    const result = await this.request<{ turnId: string }>("turn/steer", {
      threadId,
      expectedTurnId,
      input,
    });
    if (!isRecord(result) || typeof result.turnId !== "string") {
      throw new CodexProtocolError("turn/steer returned an invalid response");
    }
    return result.turnId;
  }

  public async interruptTurn(threadId: string, turnId: string): Promise<void> {
    await this.request("turn/interrupt", { threadId, turnId });
  }

  public async close(): Promise<void> {
    if (this.state === "closed") return;
    if (this.state === "idle") {
      this.state = "closed";
      return;
    }
    if (this.state === "closing") {
      await this.exitPromise;
      return;
    }
    this.state = "closing";
    const process = this.process;
    if (process === undefined) {
      this.finishClosed();
      return;
    }

    process.stdin.end();
    const exited = await this.waitForExit(this.closeTimeoutMs);
    if (!exited && process.exitCode === null && !process.killed) {
      process.kill("SIGTERM");
      await this.waitForExit(this.closeTimeoutMs);
    }
    this.finishClosed();
  }

  private async notify(
    method: string,
    params: unknown,
    allowStarting = false,
  ): Promise<void> {
    if (
      this.state !== "ready" &&
      !(allowStarting && this.state === "starting")
    ) {
      throw new CodexClientStateError(
        `Cannot send ${method} while Codex app-server client state is ${this.state}`,
      );
    }
    await this.enqueueWrite({ method, params });
  }

  private enqueueWrite(message: unknown): Promise<void> {
    const write = async (): Promise<void> => {
      const process = this.process;
      if (process === undefined || process.exitCode !== null) {
        throw new CodexProcessError("Codex app-server process is not running");
      }
      const line = `${JSON.stringify(message)}\n`;
      if (process.stdin.write(line)) return;
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onError = (error: Error): void => {
          cleanup();
          reject(
            new CodexProcessError("Failed writing to codex app-server", error),
          );
        };
        const cleanup = (): void => {
          process.stdin.off("drain", onDrain);
          process.stdin.off("error", onError);
        };
        process.stdin.once("drain", onDrain);
        process.stdin.once("error", onError);
      });
    };
    const current = this.writeChain.then(write, write);
    this.writeChain = current.catch(() => undefined);
    return current;
  }

  private handleLine(line: string): void {
    if (line.trim() === "") return;
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      this.emitClientError(
        new CodexProtocolError(
          "Received malformed JSONL from codex app-server",
          error,
        ),
      );
      return;
    }
    const message = parseWireMessage(decoded);
    if (message === undefined) {
      this.emitClientError(
        new CodexProtocolError(
          "Received an invalid message from codex app-server",
        ),
      );
      return;
    }
    this.dispatchMessage(message);
  }

  private handleStderrChunk(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      if (newline < 0) {
        this.appendStderrSegment(text.slice(start));
        return;
      }
      this.appendStderrSegment(text.slice(start, newline));
      this.flushStderrLine();
      start = newline + 1;
    }
  }

  private appendStderrSegment(segment: string): void {
    if (this.stderrLineTruncated || segment.length === 0) return;
    const remaining = this.maxDiagnosticLineLength - this.stderrBuffer.length;
    if (remaining <= 0) {
      this.stderrLineTruncated = true;
      return;
    }
    this.stderrBuffer += segment.slice(0, remaining);
    if (segment.length > remaining) this.stderrLineTruncated = true;
  }

  private flushStderrLine(): void {
    if (this.stderrBuffer === "" && !this.stderrLineTruncated) return;
    const line = this.stderrBuffer.endsWith("\r")
      ? this.stderrBuffer.slice(0, -1)
      : this.stderrBuffer;
    const diagnostic: CodexDiagnostic = {
      source: "stderr",
      message: redactDiagnostic(line),
      truncated: this.stderrLineTruncated,
    };
    this.stderrBuffer = "";
    this.stderrLineTruncated = false;
    this.emit("diagnostic", diagnostic);
  }

  private dispatchMessage(message: WireMessage): void {
    if (isServerResponse(message)) {
      this.handleResponse(message.id, message.result, message.error);
      return;
    }
    if (isServerRequest(message)) {
      void this.handleServerRequest(message);
      return;
    }
    this.handleNotification(message);
  }

  private handleResponse(
    id: JsonRpcId,
    result: unknown,
    error: JsonRpcErrorObject | undefined,
  ): void {
    const key = this.requestKey(id);
    const pending = this.pending.get(key);
    if (pending === undefined) {
      this.emitClientError(
        new CodexProtocolError(
          `Received a response for unknown request id ${String(id)}`,
        ),
      );
      return;
    }
    this.pending.delete(key);
    clearTimeout(pending.timer);
    if (error !== undefined) {
      pending.reject(new CodexRpcError(pending.method, id, error));
    } else {
      pending.resolve(result);
    }
  }

  private async handleServerRequest(request: ServerRequest): Promise<void> {
    this.emit("serverRequest", request);
    if (APPROVAL_METHODS.has(request.method)) {
      this.emit("approvalRequested", this.toApprovalRequest(request));
    }

    try {
      let result: unknown;
      const handler = this.serverRequestHandlerFor(request);
      if (handler !== undefined) {
        result = await handler(request);
      } else if (APPROVAL_METHODS.has(request.method)) {
        result = { decision: "decline" };
      } else {
        await this.enqueueWrite({
          id: request.id,
          error: {
            code: -32601,
            message: `Unsupported server request: ${request.method}`,
          },
        });
        return;
      }
      await this.enqueueWrite({ id: request.id, result });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Server request failed";
      await this.enqueueWrite({
        id: request.id,
        error: { code: -32603, message },
      }).catch((writeError: unknown) => this.emitClientError(writeError));
    }
  }

  private handleNotification(notification: ServerNotification): void {
    this.emit("notification", notification);
    if (notification.method === "error") {
      // EventEmitter treats the literal "error" event specially and throws when
      // no listener exists. App Server error notifications are protocol data,
      // not process-level client failures.
      this.emit("serverError", notification.params);
    } else {
      this.emit(notification.method, notification.params);
    }

    if (notification.method === "turn/started") {
      const params = notification.params;
      if (
        isRecord(params) &&
        isRecord(params.turn) &&
        typeof params.turn.id === "string"
      ) {
        this.getOrCreateTurnTracker(
          params.turn.id,
          typeof params.threadId === "string" ? params.threadId : undefined,
        );
      }
      return;
    }

    if (notification.method === "item/agentMessage/delta") {
      this.handleAgentDelta(notification.params);
      return;
    }

    if (notification.method === "item/completed") {
      this.handleItemCompleted(notification.params);
      return;
    }

    if (notification.method === "turn/completed") {
      this.handleTurnCompleted(notification.params);
    }
  }

  private handleAgentDelta(params: unknown): void {
    if (
      !isRecord(params) ||
      typeof params.threadId !== "string" ||
      typeof params.turnId !== "string" ||
      typeof params.itemId !== "string" ||
      typeof params.delta !== "string"
    ) {
      this.emitClientError(
        new CodexProtocolError("Invalid agent message delta"),
      );
      return;
    }
    const tracker = this.getOrCreateTurnTracker(params.turnId, params.threadId);
    tracker.deltas.set(
      params.itemId,
      `${tracker.deltas.get(params.itemId) ?? ""}${params.delta}`,
    );
    const delta: AgentMessageDelta = {
      threadId: params.threadId,
      turnId: params.turnId,
      itemId: params.itemId,
      delta: params.delta,
    };
    this.emit("agentMessageDelta", delta);
  }

  private handleItemCompleted(params: unknown): void {
    if (
      !isRecord(params) ||
      typeof params.turnId !== "string" ||
      !isRecord(params.item) ||
      params.item.type !== "agentMessage" ||
      typeof params.item.id !== "string" ||
      typeof params.item.text !== "string"
    ) {
      return;
    }
    const threadId =
      typeof params.threadId === "string" ? params.threadId : undefined;
    const tracker = this.getOrCreateTurnTracker(params.turnId, threadId);
    tracker.completedItems.set(params.item.id, {
      text: params.item.text,
      phase: typeof params.item.phase === "string" ? params.item.phase : null,
    });
  }

  private handleTurnCompleted(params: unknown): void {
    if (
      !isRecord(params) ||
      typeof params.threadId !== "string" ||
      !isRecord(params.turn) ||
      typeof params.turn.id !== "string" ||
      !["completed", "interrupted", "failed"].includes(
        String(params.turn.status),
      )
    ) {
      this.emitClientError(
        new CodexProtocolError("Invalid turn/completed notification"),
      );
      return;
    }
    const turn = params.turn as unknown as CodexTurn;
    const tracker = this.getOrCreateTurnTracker(turn.id, params.threadId);
    if (tracker.settled) return;
    tracker.settled = true;
    const finalResponse = this.collectFinalResponse(tracker);
    const error =
      isRecord(turn.error) && typeof turn.error.message === "string"
        ? turn.error.message
        : undefined;
    tracker.resolve({
      threadId: params.threadId,
      turnId: turn.id,
      status: turn.status as TurnCompletion["status"],
      finalResponse,
      ...(error === undefined ? {} : { error }),
      turn,
    });
    tracker.cleanupTimer = setTimeout(() => {
      if (this.turnTrackers.get(turn.id) === tracker) {
        this.turnTrackers.delete(turn.id);
      }
    }, 60_000);
    tracker.cleanupTimer.unref?.();
  }

  private collectFinalResponse(tracker: TurnTracker): string {
    const completed = [...tracker.completedItems.values()];
    const finals = completed.filter((item) => item.phase === "final_answer");
    if (finals.length > 0) return finals.map((item) => item.text).join("\n\n");
    const last = completed.at(-1);
    if (last !== undefined) return last.text;
    return [...tracker.deltas.values()].at(-1) ?? "";
  }

  private getOrCreateTurnTracker(
    turnId: string,
    threadId?: string,
  ): TurnTracker {
    const existing = this.turnTrackers.get(turnId);
    if (existing !== undefined) {
      if (existing.threadId === undefined && threadId !== undefined) {
        existing.threadId = threadId;
      }
      return existing;
    }
    let resolve!: (result: TurnCompletion) => void;
    let reject!: (error: unknown) => void;
    const completion = new Promise<TurnCompletion>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const tracker: TurnTracker = {
      ...(threadId === undefined ? {} : { threadId }),
      turnId,
      deltas: new Map(),
      completedItems: new Map(),
      completion,
      resolve,
      reject,
      settled: false,
    };
    this.turnTrackers.set(turnId, tracker);
    return tracker;
  }

  private withTurnControls(
    tracker: TurnTracker,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<TurnCompletion> {
    return new Promise<TurnCompletion>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const interrupt = (): void => {
        if (tracker.threadId === undefined) return;
        void this.interruptTurn(tracker.threadId, tracker.turnId).catch(
          (error: unknown) => this.emitClientError(error),
        );
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        interrupt();
        const threadId = tracker.threadId ?? "unknown";
        reject(
          new CodexTurnAbortedError(threadId, tracker.turnId, {
            cause: signal?.reason,
          }),
        );
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          interrupt();
          const threadId = tracker.threadId ?? "unknown";
          reject(
            new CodexTurnTimeoutError(threadId, tracker.turnId, timeoutMs),
          );
        }, timeoutMs);
        timer.unref?.();
      }
      tracker.completion.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            error instanceof Error
              ? error
              : new CodexProcessError("Codex turn failed", error),
          );
        },
      );
    });
  }

  private toApprovalRequest(request: ServerRequest): ApprovalRequest {
    const params = request.params;
    const approval: ApprovalRequest = {
      id: request.id,
      method: request.method,
      params,
    };
    if (isRecord(params) && typeof params.threadId === "string") {
      approval.threadId = params.threadId;
    }
    if (isRecord(params) && typeof params.turnId === "string") {
      approval.turnId = params.turnId;
    }
    return approval;
  }

  private serverRequestHandlerFor(
    request: ServerRequest,
  ): ServerRequestHandler | undefined {
    if (
      isRecord(request.params) &&
      typeof request.params.threadId === "string"
    ) {
      const handler = this.threadRequestHandlers.get(request.params.threadId);
      if (handler !== undefined) return handler;
    }
    return this.serverRequestHandler;
  }

  private releaseThreadRequestHandler(
    threadId: string,
    handler: ServerRequestHandler | undefined,
  ): void {
    if (
      handler !== undefined &&
      this.threadRequestHandlers.get(threadId) === handler
    ) {
      this.threadRequestHandlers.delete(threadId);
    }
  }

  private requireThread(
    response: { thread: CodexThread },
    method: string,
  ): CodexThread {
    if (
      !isRecord(response) ||
      !isRecord(response.thread) ||
      typeof response.thread.id !== "string"
    ) {
      throw new CodexProtocolError(`${method} returned an invalid response`);
    }
    return response.thread;
  }

  private handleProcessError(error: Error): void {
    const wrapped = new CodexProcessError(
      "Codex app-server process error",
      error,
    );
    this.rejectAll(wrapped);
    this.emitClientError(wrapped);
  }

  private handleProcessExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const wasClosing = this.state === "closing";
    if (!wasClosing && this.state !== "closed") {
      const detail =
        signal === null ? `code ${String(code)}` : `signal ${signal}`;
      const error = new CodexProcessError(
        `Codex app-server exited with ${detail}`,
      );
      this.rejectAll(error);
      this.emitClientError(error);
    }
    this.finishClosed();
    this.emit("exit", code, signal);
  }

  private rejectAll(error: unknown): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const tracker of this.turnTrackers.values()) {
      if (tracker.cleanupTimer !== undefined)
        clearTimeout(tracker.cleanupTimer);
      if (!tracker.settled) {
        tracker.settled = true;
        tracker.reject(error);
      }
    }
    this.turnTrackers.clear();
    this.threadRequestHandlers.clear();
  }

  private emitClientError(error: unknown): void {
    const normalized =
      error instanceof Error
        ? error
        : new CodexAppServerUnknownError(String(error));
    this.emit("clientError", normalized);
  }

  private async closeAfterStartFailure(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closing";
    const process = this.process;
    if (process !== undefined && process.exitCode === null && !process.killed) {
      process.stdin.end();
      process.kill("SIGTERM");
      await this.waitForExit(Math.min(this.closeTimeoutMs, 1_000));
    }
    this.finishClosed();
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.process?.exitCode !== null) return true;
    if (this.exitPromise === undefined) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([
      this.exitPromise.then(() => true as const),
      timeout,
    ]);
    if (timer !== undefined) clearTimeout(timer);
    return result;
  }

  private finishClosed(): void {
    this.lines?.close();
    this.lines = undefined;
    this.state = "closed";
    this.resolveExit?.();
    this.resolveExit = undefined;
  }

  private requestKey(id: JsonRpcId): string {
    return `${typeof id}:${String(id)}`;
  }
}

class CodexAppServerUnknownError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CodexAppServerUnknownError";
  }
}

export function redactDiagnostic(value: string): string {
  return value
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "[REDACTED]")
    .replace(
      /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /((?:app[_-]?secret|access[_-]?token|refresh[_-]?token|openai[_-]?api[_-]?key|api[_-]?key)\s*["']?\s*[:=]\s*["']?)[^"',\s}]+/gi,
      "$1[REDACTED]",
    )
    .replace(/([?&](?:token|key|secret)=)[^&\s]+/gi, "$1[REDACTED]");
}
