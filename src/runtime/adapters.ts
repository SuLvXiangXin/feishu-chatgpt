import type { ServerRequest } from "../codex/protocol.js";
import type { CodexAppServerClient } from "../codex/client.js";
import {
  FeishuCliClient,
  prepareFeishuMarkdown,
  segmentReply,
} from "../feishu/index.js";
import type { ApprovalRequest, ThreadSummary, TurnResult } from "../types.js";
import type {
  CodexPort,
  FeishuPort,
  RunTurnOptions,
  StartThreadOptions,
  StatePort,
  ThreadRecord,
} from "../service/ports.js";
import type {
  StateStore,
  ThreadRecord as StoredThreadRecord,
} from "../state/index.js";

function compactThread(thread: {
  id: string;
  name?: string | null;
  preview?: string;
  createdAt?: number;
  updatedAt?: number;
  status?: unknown;
}): ThreadSummary {
  return {
    id: thread.id,
    ...(typeof thread.name === "string" ? { name: thread.name } : {}),
    ...(thread.preview === undefined ? {} : { preview: thread.preview }),
    ...(thread.createdAt === undefined ? {} : { createdAt: thread.createdAt }),
    ...(thread.updatedAt === undefined ? {} : { updatedAt: thread.updatedAt }),
    ...(thread.status === undefined ? {} : { status: thread.status }),
  };
}

export class FeishuClientPool implements FeishuPort {
  readonly #clients = new Map<string, FeishuCliClient>();

  public constructor(private readonly binary = "lark-cli") {}

  public client(profile: string): FeishuCliClient {
    let client = this.#clients.get(profile);
    if (client === undefined) {
      client = new FeishuCliClient({ profile, binary: this.binary });
      this.#clients.set(profile, client);
    }
    return client;
  }

  public async addReaction(
    profile: string,
    messageId: string,
    emojiType: string,
  ): Promise<string> {
    return await this.client(profile).addReaction(messageId, emojiType);
  }

  public async removeReaction(
    profile: string,
    messageId: string,
    reactionId: string,
  ): Promise<void> {
    await this.client(profile).removeReaction(messageId, reactionId);
  }

  public async replyText(
    profile: string,
    messageId: string,
    text: string,
    idempotencyKey: string,
  ): Promise<void> {
    await this.#reply(profile, messageId, text, idempotencyKey, "text");
  }

  public async replyMarkdown(
    profile: string,
    messageId: string,
    markdown: string,
    idempotencyKey: string,
  ): Promise<void> {
    await this.#reply(profile, messageId, markdown, idempotencyKey, "markdown");
  }

  async #reply(
    profile: string,
    messageId: string,
    content: string,
    idempotencyKey: string,
    format: "text" | "markdown",
  ): Promise<void> {
    const rendered =
      format === "markdown" ? prepareFeishuMarkdown(content) : content;
    const parts = segmentReply(rendered);
    for (const [index, part] of parts.entries()) {
      const key = `${idempotencyKey}-${index}`.slice(0, 64);
      await this.client(profile).reply({
        messageId,
        content: part,
        format: format === "markdown" ? "post" : "text",
        idempotencyKey: key,
      });
    }
  }
}

type ApprovalHandler = RunTurnOptions["onApproval"];

export class CodexPortAdapter implements CodexPort {
  readonly #activeTurns = new Map<string, string>();

  public constructor(private readonly client: CodexAppServerClient) {}

  public async startThread(
    options: StartThreadOptions,
  ): Promise<ThreadSummary> {
    const thread = await this.client.startThread({
      cwd: options.cwd,
      sandbox: options.sandbox,
      approvalPolicy: options.approvalPolicy,
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.skipGitRepoCheck === undefined
        ? {}
        : { skipGitRepoCheck: options.skipGitRepoCheck }),
      serviceName: "feishu-codex-bridge",
    });
    await this.client.setThreadName(thread.id, options.name);
    return compactThread({ ...thread, name: options.name });
  }

  public async resumeThread(threadId: string): Promise<ThreadSummary> {
    return compactThread(await this.client.resumeThread({ threadId }));
  }

  public async runTurn(options: RunTurnOptions): Promise<TurnResult> {
    try {
      const handle = await this.client.startTurn(
        {
          threadId: options.threadId,
          input: [
            { type: "text", text: options.prompt },
            ...(options.localImages ?? []).map(
              (path): { type: "localImage"; path: string } => ({
                type: "localImage",
                path,
              }),
            ),
          ],
          cwd: options.cwd,
          approvalPolicy: options.approvalPolicy,
          sandboxPolicy:
            options.sandbox === "workspaceWrite"
              ? {
                  type: "workspaceWrite",
                  writableRoots: [options.cwd],
                  networkAccess: false,
                }
              : { type: "readOnly" },
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.effort === undefined ? {} : { effort: options.effort }),
        },
        {
          timeoutMs: options.timeoutMs,
          signal: options.signal,
          serverRequestHandler: async (request) =>
            this.#handleServerRequest(request, options.onApproval),
        },
      );
      this.#activeTurns.set(options.threadId, handle.turnId);
      const result = await handle.completion;
      return {
        threadId: result.threadId,
        turnId: result.turnId,
        status: result.status,
        finalResponse: result.finalResponse,
        ...(result.error === undefined ? {} : { error: result.error }),
      };
    } finally {
      this.#activeTurns.delete(options.threadId);
    }
  }

  public async interrupt(threadId: string, turnId?: string): Promise<void> {
    const activeTurn = turnId ?? this.#activeTurns.get(threadId);
    if (activeTurn !== undefined) {
      await this.client.interruptTurn(threadId, activeTurn);
    }
  }

  public async steer(threadId: string, prompt: string): Promise<void> {
    const activeTurn = this.#activeTurns.get(threadId);
    if (activeTurn === undefined) {
      throw new Error(`Thread ${threadId} does not have an active turn`);
    }
    await this.client.steerTurn(threadId, activeTurn, [
      { type: "text", text: prompt },
    ]);
  }

  public async listThreads(cwd: string): Promise<ThreadSummary[]> {
    const result = await this.client.listThreads({
      cwd,
      limit: 100,
      sortKey: "updated_at",
      sortDirection: "desc",
      sourceKinds: ["appServer"],
    });
    return result.data.map(compactThread);
  }

  public async renameThread(threadId: string, name: string): Promise<void> {
    await this.client.setThreadName(threadId, name);
  }

  public async archiveThread(threadId: string): Promise<void> {
    await this.client.archiveThread(threadId);
  }

  async #handleServerRequest(
    request: ServerRequest,
    handler: ApprovalHandler,
  ): Promise<unknown> {
    const params = isRecord(request.params) ? request.params : {};
    const threadId =
      typeof params.threadId === "string" ? params.threadId : undefined;
    const approval: ApprovalRequest = {
      requestId: request.id,
      method: request.method,
      params: request.params,
      ...(threadId === undefined ? {} : { threadId }),
      ...(typeof params.turnId === "string" ? { turnId: params.turnId } : {}),
    };
    const decision = await handler(approval);
    return { decision: decision === "approved" ? "accept" : "decline" };
  }
}

export class StatePortAdapter implements StatePort {
  public constructor(private readonly store: StateStore) {}

  public claimEvent(
    message: Parameters<StatePort["claimEvent"]>[0],
  ): Promise<boolean> {
    const claimed = this.store.claimInboundEvent({
      eventId: message.eventId,
      profile: message.profile,
      messageId: message.messageId,
      receivedAt: message.receivedAt,
    });
    if (claimed)
      this.store.setInboundEventStatus(message.eventId, "processing");
    return Promise.resolve(claimed);
  }

  public completeEvent(eventId: string): Promise<void> {
    this.store.setInboundEventStatus(eventId, "completed");
    return Promise.resolve();
  }

  public failEvent(eventId: string, code: string): Promise<void> {
    this.store.setInboundEventStatus(eventId, "failed", code);
    return Promise.resolve();
  }

  public getCurrentThread(
    projectId: string,
  ): Promise<ThreadRecord | undefined> {
    return Promise.resolve(
      this.#mapThread(this.store.getCurrentThread(projectId)),
    );
  }

  public setCurrentThread(
    projectId: string,
    thread: ThreadSummary,
    cwd: string,
  ): Promise<void> {
    const existing = this.store.getThread(thread.id);
    if (existing === undefined) {
      this.store.createThread({
        threadId: thread.id,
        projectId,
        cwd,
        ...(thread.name === undefined ? {} : { displayName: thread.name }),
      });
    } else if (existing.projectId !== projectId || existing.cwd !== cwd) {
      throw new Error(`Thread ${thread.id} belongs to another project or cwd`);
    } else {
      this.store.updateThread(thread.id, {
        status: "active",
        ...(thread.name === undefined ? {} : { displayName: thread.name }),
      });
    }
    this.store.setCurrentThread(projectId, thread.id);
    return Promise.resolve();
  }

  public clearCurrentThread(projectId: string): Promise<void> {
    const current = this.store.getCurrentThread(projectId);
    if (current !== undefined) {
      this.store.updateThread(current.threadId, { status: "archived" });
    }
    this.store.clearCurrentThread(projectId);
    return Promise.resolve();
  }

  public listProjectThreads(projectId: string): Promise<ThreadRecord[]> {
    return Promise.resolve(
      this.store
        .listThreads(projectId)
        .map((thread) => this.#mapThread(thread))
        .filter((thread): thread is ThreadRecord => thread !== undefined),
    );
  }

  public ownsThread(projectId: string, threadId: string): Promise<boolean> {
    return Promise.resolve(
      this.store.getThread(threadId)?.projectId === projectId,
    );
  }

  public recordTurn(
    _projectId: string,
    eventId: string,
    result: TurnResult,
  ): Promise<void> {
    this.store.startTurn({
      turnId: result.turnId,
      threadId: result.threadId,
      eventId,
      status: "running",
    });
    this.store.setTurnStatus(
      result.turnId,
      result.status,
      result.error === undefined ? undefined : "CODEX_TURN_FAILED",
    );
    return Promise.resolve();
  }

  #mapThread(thread: StoredThreadRecord | undefined): ThreadRecord | undefined {
    if (thread === undefined) return undefined;
    return {
      id: thread.threadId,
      projectId: thread.projectId,
      cwd: thread.cwd,
      ...(thread.displayName === undefined ? {} : { name: thread.displayName }),
      createdAt: thread.createdAt,
      updatedAt: thread.lastUsedAt,
      status: thread.status,
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
