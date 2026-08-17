import type { JsonRpcErrorObject, JsonRpcId } from "./protocol.js";

export class CodexAppServerError extends Error {
  public constructor(
    message: string,
    public readonly code: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CodexAppServerError";
  }
}

export class CodexRpcError extends CodexAppServerError {
  public constructor(
    public readonly method: string,
    public readonly requestId: JsonRpcId,
    public readonly rpcError: JsonRpcErrorObject,
  ) {
    super(
      `Codex app-server request ${method} failed (${rpcError.code}): ${rpcError.message}`,
      "CODEX_RPC_ERROR",
    );
    this.name = "CodexRpcError";
  }
}

export class CodexRequestTimeoutError extends CodexAppServerError {
  public constructor(
    public readonly method: string,
    public readonly timeoutMs: number,
  ) {
    super(
      `Codex app-server request ${method} timed out after ${timeoutMs}ms`,
      "CODEX_REQUEST_TIMEOUT",
    );
    this.name = "CodexRequestTimeoutError";
  }
}

export class CodexTurnTimeoutError extends CodexAppServerError {
  public constructor(
    public readonly threadId: string,
    public readonly turnId: string,
    public readonly timeoutMs: number,
  ) {
    super(
      `Codex turn ${turnId} timed out after ${timeoutMs}ms`,
      "CODEX_TURN_TIMEOUT",
    );
    this.name = "CodexTurnTimeoutError";
  }
}

export class CodexTurnAbortedError extends CodexAppServerError {
  public constructor(
    public readonly threadId: string,
    public readonly turnId?: string,
    options?: ErrorOptions,
  ) {
    super(
      turnId === undefined
        ? `Codex turn for thread ${threadId} was aborted before it started`
        : `Codex turn ${turnId} was aborted`,
      "CODEX_TURN_ABORTED",
      options,
    );
    this.name = "CodexTurnAbortedError";
  }
}

export class CodexProcessError extends CodexAppServerError {
  public constructor(message: string, cause?: unknown) {
    super(
      message,
      "CODEX_PROCESS_ERROR",
      cause === undefined ? undefined : { cause },
    );
    this.name = "CodexProcessError";
  }
}

export class CodexProtocolError extends CodexAppServerError {
  public constructor(message: string, cause?: unknown) {
    super(
      message,
      "CODEX_PROTOCOL_ERROR",
      cause === undefined ? undefined : { cause },
    );
    this.name = "CodexProtocolError";
  }
}

export class CodexClientStateError extends CodexAppServerError {
  public constructor(message: string) {
    super(message, "CODEX_CLIENT_STATE");
    this.name = "CodexClientStateError";
  }
}
