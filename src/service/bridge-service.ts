import type { Logger } from "pino";

import { BridgeError, errorMessage } from "../errors.js";
import type { ProjectQueueManager } from "../routing/project-queue.js";
import type { RouteResolver } from "../routing/route-table.js";
import type {
  InboundMessage,
  ResolvedProjectRoute,
  ThreadSummary,
} from "../types.js";
import type { ApprovalManager } from "./approval-manager.js";
import { HELP_TEXT, parseChatCommand, type ChatCommand } from "./commands.js";
import { opaqueId } from "./logger.js";
import type {
  BridgeServiceOptions,
  CodexPort,
  FeishuPort,
  StatePort,
} from "./ports.js";
import { ProjectModeStore } from "./project-mode.js";

export class BridgeService {
  readonly #modes = new ProjectModeStore();
  readonly #rateWindows = new Map<string, number[]>();

  public constructor(
    private readonly routes: RouteResolver,
    private readonly queue: ProjectQueueManager,
    private readonly feishu: FeishuPort,
    private readonly codex: CodexPort,
    private readonly state: StatePort,
    private readonly approvals: ApprovalManager,
    private readonly logger: Logger,
    private readonly options: BridgeServiceOptions,
  ) {}

  public async handleMessage(message: InboundMessage): Promise<void> {
    let route: ResolvedProjectRoute;
    try {
      route = this.routes.resolve(message);
    } catch (error) {
      this.logger.warn(
        {
          error,
          profile: message.profile,
          chat: opaqueId(message.chatId),
          sender: opaqueId(message.senderId),
        },
        "Rejected inbound Feishu message",
      );
      return;
    }

    if (!(await this.state.claimEvent(message))) return;

    const command = parseChatCommand(message.content);
    const outOfBand =
      command?.type === "stop" ||
      command?.type === "steer" ||
      command?.type === "approve" ||
      command?.type === "deny";
    if (!outOfBand && !this.#acceptRate(route.projectId, message.senderId)) {
      await this.state.failEvent(message.eventId, "RATE_LIMITED");
      await this.#reply(
        message,
        "请求过于频繁，请稍等一分钟后再试。",
        "rate-limited",
      );
      return;
    }

    if (command?.type === "stop") {
      await this.#handleStop(message, route);
      return;
    }
    if (command?.type === "steer") {
      try {
        const thread = await this.#requireCurrentThread(route);
        await this.codex.steer(thread.id, command.prompt);
        await this.state.completeEvent(message.eventId);
        await this.#reply(message, "已将纠正指令发送给当前任务。", "steer");
      } catch (error) {
        const code =
          error instanceof BridgeError ? error.code : "CODEX_STEER_FAILED";
        await this.state.failEvent(message.eventId, code);
        await this.#reply(
          message,
          `无法 steer 当前任务（${code}）：${errorMessage(error)}`,
          "steer-error",
        );
      }
      return;
    }
    if (command?.type === "approve" || command?.type === "deny") {
      try {
        await this.#handleCommand(message, route, command);
        await this.state.completeEvent(message.eventId);
      } catch (error) {
        const code = error instanceof BridgeError ? error.code : "UNEXPECTED";
        await this.state.failEvent(message.eventId, code);
        await this.#reply(
          message,
          `审批处理失败（${code}）：${errorMessage(error)}`,
          "approval-error",
        );
      }
      return;
    }

    let processingReactionId: string | undefined;
    try {
      if (command === undefined) {
        try {
          processingReactionId = await this.feishu.addReaction(
            message.profile,
            message.messageId,
            "Typing",
          );
        } catch (error) {
          this.logger.warn(
            { error, eventId: opaqueId(message.eventId) },
            "Failed to add processing reaction",
          );
        }
      }
      await this.queue.enqueue(route.realProjectPath, async (signal) => {
        if (command === undefined) {
          await this.#handlePrompt(message, route, signal);
        } else {
          await this.#handleCommand(message, route, command);
        }
      });
      await this.state.completeEvent(message.eventId);
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : "UNEXPECTED";
      await this.state.failEvent(message.eventId, code);
      this.logger.error(
        {
          error,
          projectId: route.projectId,
          eventId: opaqueId(message.eventId),
        },
        "Failed to process Feishu message",
      );
      await this.#reply(
        message,
        `处理失败（${code}）：${errorMessage(error)}`,
        "error",
      );
    } finally {
      if (processingReactionId !== undefined) {
        await this.feishu
          .removeReaction(
            message.profile,
            message.messageId,
            processingReactionId,
          )
          .catch((error: unknown) => {
            this.logger.warn(
              { error, eventId: opaqueId(message.eventId) },
              "Failed to remove processing reaction",
            );
          });
      }
    }
  }

  public shutdown(): void {
    this.approvals.denyAll();
  }

  async #handlePrompt(
    message: InboundMessage,
    route: ResolvedProjectRoute,
    signal: AbortSignal,
  ): Promise<void> {
    let thread = await this.state.getCurrentThread(route.projectId);
    if (thread === undefined) {
      const created = await this.codex.startThread({
        cwd: route.realProjectPath,
        name: `Feishu · ${route.name}`,
        sandbox: this.#modes.get(route),
        approvalPolicy: route.approvalPolicy,
        ...(this.options.model === undefined
          ? {}
          : { model: this.options.model }),
        ...(this.options.effort === undefined
          ? {}
          : { effort: this.options.effort }),
        skipGitRepoCheck: route.skipGitRepoCheck,
      });
      await this.state.setCurrentThread(
        route.projectId,
        created,
        route.realProjectPath,
      );
      thread = {
        ...created,
        projectId: route.projectId,
        cwd: route.realProjectPath,
      };
    } else {
      if (thread.cwd !== route.realProjectPath) {
        throw new BridgeError(
          "CODEX_THREAD_CWD_MISMATCH",
          "Stored thread belongs to a different project path",
        );
      }
      await this.codex.resumeThread(thread.id);
    }

    const result = await this.codex.runTurn({
      threadId: thread.id,
      prompt: message.content,
      cwd: route.realProjectPath,
      sandbox: this.#modes.get(route),
      approvalPolicy: route.approvalPolicy,
      ...(this.options.model === undefined
        ? {}
        : { model: this.options.model }),
      ...(this.options.effort === undefined
        ? {}
        : { effort: this.options.effort }),
      ...(message.localImages === undefined
        ? {}
        : { localImages: message.localImages }),
      timeoutMs: route.turnTimeoutSeconds * 1000,
      signal,
      onApproval: async (request) => {
        const pending = this.approvals.request(
          route.projectId,
          message.senderId,
          request,
          this.options.approvalTimeoutMs,
        );
        await this.#reply(
          message,
          `Codex 请求审批：${request.method}\n请求编号：${pending.publicId}\n使用 /approve ${pending.publicId} 或 /deny ${pending.publicId}`,
          `approval-${pending.publicId}`,
        );
        return pending.decision;
      },
    });
    await this.state.recordTurn(route.projectId, message.eventId, result);
    const text =
      result.finalResponse.trim() === ""
        ? `Codex turn ${result.status}`
        : result.finalResponse;
    await this.#reply(message, text, "final", true);
  }

  async #handleCommand(
    message: InboundMessage,
    route: ResolvedProjectRoute,
    command: ChatCommand,
  ): Promise<void> {
    switch (command.type) {
      case "help":
        await this.#reply(message, HELP_TEXT, "help");
        return;
      case "status": {
        const thread = await this.state.getCurrentThread(route.projectId);
        const snapshot = this.queue.snapshot(route.realProjectPath)[0];
        await this.#reply(
          message,
          [
            `项目：${route.name}`,
            `路径：${route.realProjectPath}`,
            `Thread：${thread?.id ?? "尚未创建"}`,
            `权限：${this.#modes.get(route)}`,
            `运行中：${snapshot?.running === true ? "是" : "否"}`,
            `排队：${snapshot?.pending ?? 0}`,
          ].join("\n"),
          "status",
        );
        return;
      }
      case "new": {
        const thread = await this.codex.startThread({
          cwd: route.realProjectPath,
          name: command.name ?? `Feishu · ${route.name}`,
          sandbox: this.#modes.get(route),
          approvalPolicy: route.approvalPolicy,
          ...(this.options.model === undefined
            ? {}
            : { model: this.options.model }),
          ...(this.options.effort === undefined
            ? {}
            : { effort: this.options.effort }),
          skipGitRepoCheck: route.skipGitRepoCheck,
        });
        await this.state.setCurrentThread(
          route.projectId,
          thread,
          route.realProjectPath,
        );
        await this.#reply(message, `已创建新 thread：${thread.id}`, "new");
        return;
      }
      case "threads": {
        const threads = await this.state.listProjectThreads(route.projectId);
        const text =
          threads.length === 0
            ? "当前项目还没有 thread。"
            : threads
                .slice(0, 20)
                .map(
                  (thread, index) =>
                    `${index + 1}. ${thread.name ?? "未命名"} — ${thread.id}${
                      thread.updatedAt === undefined
                        ? ""
                        : ` — ${new Date(thread.updatedAt).toLocaleString("zh-CN")}`
                    }`,
                )
                .join("\n");
        await this.#reply(message, text, "threads");
        return;
      }
      case "resume": {
        const indexed = Number.parseInt(command.thread, 10);
        const threadId = /^\d+$/u.test(command.thread)
          ? (await this.state.listProjectThreads(route.projectId))[indexed - 1]
              ?.id
          : command.thread;
        if (
          threadId === undefined ||
          !(await this.state.ownsThread(route.projectId, threadId))
        ) {
          throw new BridgeError(
            "CODEX_THREAD_NOT_OWNED",
            "This thread does not belong to the bound project",
          );
        }
        const thread = await this.codex.resumeThread(threadId);
        await this.state.setCurrentThread(
          route.projectId,
          thread,
          route.realProjectPath,
        );
        await this.#reply(message, `已切换到 thread：${thread.id}`, "resume");
        return;
      }
      case "rename": {
        const thread = await this.#requireCurrentThread(route);
        await this.codex.renameThread(thread.id, command.name);
        await this.state.setCurrentThread(
          route.projectId,
          { ...thread, name: command.name },
          route.realProjectPath,
        );
        await this.#reply(message, `已重命名为：${command.name}`, "rename");
        return;
      }
      case "archive": {
        const thread = await this.#requireCurrentThread(route);
        await this.codex.archiveThread(thread.id);
        await this.state.clearCurrentThread(route.projectId);
        await this.#reply(message, "当前 thread 已归档。", "archive");
        return;
      }
      case "app": {
        const thread = await this.state.getCurrentThread(route.projectId);
        await this.#reply(
          message,
          thread === undefined
            ? "当前项目还没有 Codex task。发送一条任务后，它会以“Feishu · 项目名”出现在桌面 App；如果未自动显示，可用 /threads 查看 ID。"
            : `在桌面 App 中查找“${thread.name ?? `Feishu · ${route.name}`}”。当前 task ID：${thread.id}。App Server 创建的 task 是否自动显示取决于当前 Codex App 版本。`,
          "app",
        );
        return;
      }
      case "readonly":
        this.#modes.set(route.projectId, "readOnly");
        await this.#reply(message, "后续 turn 已切换为只读。", "readonly");
        return;
      case "workspace":
        this.#modes.set(route.projectId, "workspaceWrite");
        await this.#reply(
          message,
          "后续 turn 可在绑定项目内写入。",
          "workspace",
        );
        return;
      case "approve":
      case "deny":
        this.approvals.decide(
          command.requestId,
          route.projectId,
          message.senderId,
          command.type === "approve" ? "approved" : "denied",
        );
        await this.#reply(
          message,
          `审批 ${command.requestId} 已${command.type === "approve" ? "通过" : "拒绝"}。`,
          command.type,
        );
        return;
      case "stop":
      case "steer":
        return;
      case "unknown":
        await this.#reply(
          message,
          `未知命令：${command.name}\n\n${HELP_TEXT}`,
          "unknown",
        );
    }
  }

  async #handleStop(
    message: InboundMessage,
    route: ResolvedProjectRoute,
  ): Promise<void> {
    const interrupted = this.queue.interrupt(route.realProjectPath);
    const thread = await this.state.getCurrentThread(route.projectId);
    if (thread !== undefined)
      await this.codex.interrupt(thread.id).catch(() => {});
    await this.state.completeEvent(message.eventId);
    await this.#reply(
      message,
      interrupted ? "已请求停止当前任务。" : "当前没有运行中的任务。",
      "stop",
    );
  }

  async #requireCurrentThread(
    route: ResolvedProjectRoute,
  ): Promise<ThreadSummary> {
    const thread = await this.state.getCurrentThread(route.projectId);
    if (thread === undefined) {
      throw new BridgeError(
        "CODEX_THREAD_MISSING",
        "The project does not have a current thread",
      );
    }
    return thread;
  }

  async #reply(
    message: InboundMessage,
    text: string,
    suffix: string,
    markdown = false,
  ): Promise<void> {
    const key = `${message.eventId}-${suffix}`.slice(0, 64);
    if (markdown) {
      await this.feishu.replyMarkdown(
        message.profile,
        message.messageId,
        text,
        key,
      );
    } else {
      await this.feishu.replyText(
        message.profile,
        message.messageId,
        text,
        key,
      );
    }
  }

  #acceptRate(projectId: string, senderId: string): boolean {
    const key = `${projectId}\u0000${senderId}`;
    const cutoff = Date.now() - 60_000;
    const recent = (this.#rateWindows.get(key) ?? []).filter(
      (timestamp) => timestamp >= cutoff,
    );
    if (recent.length >= 20) {
      this.#rateWindows.set(key, recent);
      return false;
    }
    recent.push(Date.now());
    this.#rateWindows.set(key, recent);
    return true;
  }
}
