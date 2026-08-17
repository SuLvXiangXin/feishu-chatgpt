import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";

import type { Logger } from "pino";

import { CodexAppServerClient } from "../codex/index.js";
import { loadBridgeConfig, type LoadedBridgeConfig } from "../config/index.js";
import { writeFileAtomic } from "../config/atomic.js";
import { BridgeError } from "../errors.js";
import { normalizeInboundEvent } from "../feishu/index.js";
import {
  ProjectQueueManager,
  type QueueSnapshot,
} from "../routing/project-queue.js";
import { ReloadableRouteTable, RouteTable } from "../routing/route-table.js";
import { ApprovalManager } from "../service/approval-manager.js";
import { BridgeService } from "../service/bridge-service.js";
import { createLogger, opaqueId } from "../service/logger.js";
import type { BridgeServiceOptions } from "../service/ports.js";
import { StateStore } from "../state/index.js";
import type { BotConfig, InboundMessage } from "../types.js";
import {
  CodexPortAdapter,
  FeishuClientPool,
  StatePortAdapter,
} from "./adapters.js";
import { ProfileSupervisor } from "./profile-supervisor.js";

export interface RuntimeStatus {
  version: 1;
  pid: number;
  startedAt: string;
  updatedAt: string;
  configHash: string;
  healthy: boolean;
  codex: "ready" | "stopped";
  profiles: Record<string, { healthy: boolean; detail: string }>;
  routes: number;
  queues: QueueSnapshot[];
}

export class BridgeRuntime {
  private loaded: LoadedBridgeConfig | undefined;
  private logger: Logger | undefined;
  private state: StateStore | undefined;
  private codexClient: CodexAppServerClient | undefined;
  private routes: ReloadableRouteTable | undefined;
  private queue: ProjectQueueManager | undefined;
  private bridge: BridgeService | undefined;
  private feishu: FeishuClientPool | undefined;
  private readonly supervisors = new Map<string, ProfileSupervisor>();
  private readonly botByProfile = new Map<string, BotConfig>();
  private readonly profileHealth = new Map<
    string,
    { healthy: boolean; detail: string }
  >();
  private serviceOptions: BridgeServiceOptions | undefined;
  private startedAt = new Date();
  private stopping = false;

  public constructor(public readonly configPath: string) {}

  public get dataDirectory(): string | undefined {
    return this.loaded?.config.service.dataDir;
  }

  public async start(): Promise<void> {
    if (this.loaded !== undefined) {
      throw new BridgeError(
        "SERVICE_ALREADY_STARTED",
        "Runtime is already started",
      );
    }
    const loaded = await loadBridgeConfig(this.configPath);
    const logger = createLogger(loaded.config.service.logLevel);
    this.loaded = loaded;
    this.logger = logger;
    this.startedAt = new Date();
    await mkdir(loaded.config.service.dataDir, {
      recursive: true,
      mode: 0o700,
    });

    const state = await StateStore.open(
      resolve(loaded.config.service.dataDir, "bridge.sqlite"),
    );
    this.state = state;
    const interrupted = state.interruptIncompleteTurns();
    if (interrupted > 0) {
      logger.warn({ interrupted }, "Marked incomplete turns as interrupted");
    }
    this.#syncProjects(loaded);

    const routeTable = new ReloadableRouteTable(
      await RouteTable.fromConfig(loaded.config),
    );
    this.routes = routeTable;
    const queue = new ProjectQueueManager(
      loaded.config.service.maxGlobalConcurrency,
    );
    this.queue = queue;
    const feishu = new FeishuClientPool();
    this.feishu = feishu;

    const codexClient = new CodexAppServerClient({
      binary: loaded.config.codex.binary,
    });
    this.codexClient = codexClient;
    codexClient.on("clientError", (error: unknown) => {
      if (this.stopping) {
        logger.debug({ error }, "Codex App Server exited during shutdown");
      } else {
        logger.error({ error }, "Codex App Server client error");
      }
    });
    codexClient.on("serverError", (error: unknown) => {
      logger.warn({ error }, "Codex App Server reported a turn error");
    });
    codexClient.on("diagnostic", (diagnostic: unknown) => {
      logger.debug({ diagnostic }, "Codex diagnostic");
    });
    await codexClient.start();
    const codex = new CodexPortAdapter(codexClient);
    this.serviceOptions = {
      ...(loaded.config.codex.model === undefined
        ? {}
        : { model: loaded.config.codex.model }),
      ...(loaded.config.codex.effort === undefined
        ? {}
        : { effort: loaded.config.codex.effort }),
      approvalTimeoutMs: 5 * 60_000,
    };
    this.bridge = new BridgeService(
      routeTable,
      queue,
      feishu,
      codex,
      new StatePortAdapter(state),
      new ApprovalManager(),
      logger,
      this.serviceOptions,
    );

    this.#replaceBotMap(loaded);
    await Promise.all(
      [...this.botByProfile.keys()].map(async (profile) => {
        await this.#addProfile(profile);
      }),
    );
    await this.#writeStatus();
    logger.info(
      {
        routes: routeTable.list().length,
        profiles: this.botByProfile.size,
        configHash: loaded.configHash.slice(0, 12),
      },
      "Feishu Codex bridge started",
    );
  }

  public async reload(): Promise<void> {
    const current = this.#requireLoaded();
    const next = await loadBridgeConfig(this.configPath);
    if (next.config.service.dataDir !== current.config.service.dataDir) {
      throw new BridgeError(
        "CONFIG_RELOAD_RESTART_REQUIRED",
        "Changing service.dataDir requires a service restart",
      );
    }
    if (next.config.codex.binary !== current.config.codex.binary) {
      throw new BridgeError(
        "CONFIG_RELOAD_RESTART_REQUIRED",
        "Changing codex.binary requires a service restart",
      );
    }
    if (
      next.config.service.maxGlobalConcurrency !==
      current.config.service.maxGlobalConcurrency
    ) {
      throw new BridgeError(
        "CONFIG_RELOAD_RESTART_REQUIRED",
        "Changing maxGlobalConcurrency requires a service restart",
      );
    }

    const nextTable = await RouteTable.fromConfig(next.config);
    const nextProfiles = new Set(
      next.config.bots
        .filter((bot) => bot.enabled)
        .map((bot) => bot.larkProfile),
    );
    const additions = [...nextProfiles].filter(
      (profile) => !this.supervisors.has(profile),
    );
    for (const profile of additions) {
      const bot = next.config.bots.find(
        (candidate) => candidate.enabled && candidate.larkProfile === profile,
      );
      if (bot !== undefined) this.botByProfile.set(profile, bot);
      await this.#addProfile(profile);
    }

    this.#syncProjects(next);
    this.routes?.replace(nextTable);
    this.#replaceBotMap(next);
    if (this.serviceOptions !== undefined) {
      if (next.config.codex.model === undefined)
        delete this.serviceOptions.model;
      else this.serviceOptions.model = next.config.codex.model;
      if (next.config.codex.effort === undefined)
        delete this.serviceOptions.effort;
      else this.serviceOptions.effort = next.config.codex.effort;
    }
    this.loaded = next;

    const removals = [...this.supervisors.keys()].filter(
      (profile) => !nextProfiles.has(profile),
    );
    for (const profile of removals) await this.#removeProfile(profile);
    await this.#writeStatus();
    this.logger?.info(
      {
        routes: nextTable.list().length,
        configHash: next.configHash.slice(0, 12),
      },
      "Configuration reloaded",
    );
  }

  public async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.bridge?.shutdown();
    await Promise.all(
      [...this.supervisors.values()].map(async (supervisor) =>
        supervisor.stop(),
      ),
    );
    this.supervisors.clear();
    await this.codexClient?.close();
    this.state?.close();
    await this.#writeStatus("stopped").catch(() => {});
    this.logger?.info("Feishu Codex bridge stopped");
    this.loaded = undefined;
  }

  async #addProfile(profile: string): Promise<void> {
    if (this.supervisors.has(profile)) return;
    const logger = this.#requireLogger();
    const supervisor = new ProfileSupervisor({
      profile,
      logger,
      onEvent: async (raw) => this.#handleRawEvent(profile, raw),
      onDiagnostic: (line) =>
        logger.debug(
          { profile, diagnostic: line.slice(0, 1_000) },
          "lark-cli event diagnostic",
        ),
      onInvalidLine: (_line, error) =>
        logger.warn({ error, profile }, "Ignored invalid Feishu event line"),
      onHealth: (healthy, detail) => {
        this.profileHealth.set(profile, { healthy, detail });
        void this.#writeStatus().catch(() => {});
      },
    });
    this.supervisors.set(profile, supervisor);
    await supervisor.start();
  }

  async #removeProfile(profile: string): Promise<void> {
    const supervisor = this.supervisors.get(profile);
    if (supervisor === undefined) return;
    await supervisor.stop();
    this.supervisors.delete(profile);
    this.profileHealth.delete(profile);
  }

  async #handleRawEvent(profile: string, raw: unknown): Promise<void> {
    const bot = this.botByProfile.get(profile);
    if (
      bot === undefined ||
      this.bridge === undefined ||
      this.routes === undefined
    )
      return;
    try {
      let message = normalizeInboundEvent(raw, { profile, botId: bot.id });
      const route = this.routes.get(profile, message.chatId);
      if (route === undefined || !route.allowedUsers.includes(message.senderId))
        return;
      if (!SUPPORTED_MESSAGE_TYPES.has(message.messageType)) {
        await this.feishu?.replyText(
          profile,
          message.messageId,
          "当前支持文字、富文本、图片和普通文件；该消息类型暂不支持。",
          `${message.eventId}-unsupported`.slice(0, 64),
        );
        return;
      }
      if (message.content.length > MAX_INPUT_LENGTH) {
        await this.feishu?.replyText(
          profile,
          message.messageId,
          `消息过长，请缩短到 ${String(MAX_INPUT_LENGTH)} 个字符以内。`,
          `${message.eventId}-too-long`.slice(0, 64),
        );
        return;
      }
      message = this.#applyMentionPolicy(message, route.requireMention);
      if (message.content.trim().length === 0) return;
      let materialized;
      try {
        materialized = await this.#materializeAttachments(message);
      } catch (error) {
        this.logger?.warn(
          { error, profile, event: opaqueId(message.eventId) },
          "Attachment materialization failed",
        );
        await this.feishu?.replyText(
          profile,
          message.messageId,
          `附件处理失败：${error instanceof BridgeError ? error.code : "ATTACHMENT_ERROR"}。请检查机器人消息读取权限和文件大小。`,
          `${message.eventId}-attachment-error`.slice(0, 64),
        );
        return;
      }
      try {
        await this.bridge.handleMessage(materialized.message);
      } finally {
        if (materialized.directory !== undefined) {
          await rm(materialized.directory, {
            recursive: true,
            force: true,
          }).catch(() => {});
        }
      }
    } catch (error) {
      this.logger?.warn(
        { error, profile, event: opaqueId(eventIdentity(raw)) },
        "Ignored invalid or unauthorized Feishu event",
      );
    }
  }

  #applyMentionPolicy(
    message: InboundMessage,
    requireMention: boolean,
  ): InboundMessage {
    if (message.chatType !== "group") return message;
    if (message.messageType === "image" || message.messageType === "file") {
      return message;
    }
    const match = message.content.match(/^\s*@\S+(?:\s+|$)/u);
    if (requireMention && match === null) {
      throw new BridgeError(
        "ROUTE_MENTION_REQUIRED",
        "Group message did not mention the bot",
      );
    }
    if (match === null) return message;
    return { ...message, content: message.content.slice(match[0].length) };
  }

  async #materializeAttachments(message: InboundMessage): Promise<{
    message: InboundMessage;
    directory?: string;
  }> {
    if (!ATTACHMENT_MESSAGE_TYPES.has(message.messageType)) return { message };
    const client = this.feishu?.client(message.profile);
    const dataDir = this.loaded?.config.service.dataDir;
    if (client === undefined || dataDir === undefined) return { message };
    const details = await client.getMessages([message.messageId]);
    const source = details[0]?.content ?? message.content;
    const keys = [...source.matchAll(/\b(?:img|file)_[A-Za-z0-9_-]+\b/gu)]
      .map((match) => match[0])
      .slice(0, 5);
    if (keys.length === 0) return { message };

    const root = resolve(dataDir, "attachments");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(resolve(root, "event-"));
    const images: string[] = [];
    const textParts: string[] = [];
    try {
      for (const [index, key] of keys.entries()) {
        const kind = key.startsWith("img_") ? "image" : "file";
        const before = new Set(await readdir(directory));
        await client.downloadResource({
          messageId: message.messageId,
          fileKey: key,
          type: kind,
          output: `attachment-${String(index)}`,
          cwd: directory,
        });
        const after = await readdir(directory);
        const created = after.find((name) => !before.has(name));
        if (created === undefined) continue;
        const path = resolve(directory, created);
        const metadata = await stat(path);
        if (metadata.size > MAX_ATTACHMENT_BYTES) {
          throw new BridgeError(
            "FEISHU_ATTACHMENT_TOO_LARGE",
            `Attachment exceeds ${String(MAX_ATTACHMENT_BYTES)} bytes`,
          );
        }
        if (kind === "image") {
          images.push(path);
          continue;
        }
        if (metadata.size <= MAX_TEXT_ATTACHMENT_BYTES) {
          const contents = await readFile(path);
          if (!contents.includes(0)) {
            const used =
              message.content.length +
              textParts.reduce((total, part) => total + part.length, 0);
            const remaining = Math.max(0, MAX_INPUT_LENGTH - used - 100);
            const text = contents.toString("utf8");
            textParts.push(
              remaining > 0
                ? `\n\n附件 ${String(index + 1)}（${created}）：\n\n\`\`\`text\n${text.slice(0, remaining)}\n\`\`\``
                : `\n\n附件 ${String(index + 1)}（${created}）未内联：当前消息已达到长度上限。`,
            );
            continue;
          }
        }
        textParts.push(
          `\n\n附件 ${String(index + 1)}（${created}，${String(metadata.size)} bytes）是二进制文件，仅提供元数据。`,
        );
      }
      return {
        message: {
          ...message,
          content: `${message.content}${textParts.join("")}`,
          ...(images.length === 0 ? {} : { localImages: images }),
        },
        directory,
      };
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  #syncProjects(loaded: LoadedBridgeConfig): void {
    if (this.state === undefined) return;
    const enabledRouteKeys = new Set<string>();
    for (const bot of loaded.config.bots) {
      for (const route of bot.routes) {
        if (bot.enabled && route.enabled) {
          enabledRouteKeys.add(`${bot.larkProfile}\u0000${route.chatId}`);
        }
      }
    }
    const enabledProjectIds = new Set(
      loaded.resolvedRoutes
        .filter((route) =>
          enabledRouteKeys.has(`${route.larkProfile}\u0000${route.chatId}`),
        )
        .map((route) => route.projectId),
    );
    this.state.syncProjects(
      loaded.resolvedRoutes,
      loaded.configHash,
      enabledProjectIds,
    );
  }

  #replaceBotMap(loaded: LoadedBridgeConfig): void {
    this.botByProfile.clear();
    for (const bot of loaded.config.bots) {
      if (bot.enabled) this.botByProfile.set(bot.larkProfile, bot);
    }
  }

  async #writeStatus(codex: "ready" | "stopped" = "ready"): Promise<void> {
    const loaded = this.loaded;
    if (loaded === undefined) return;
    const profiles = Object.fromEntries(this.profileHealth);
    const healthyProfiles = Object.values(profiles).every(
      (profile) => profile.healthy,
    );
    const status: RuntimeStatus = {
      version: 1,
      pid: process.pid,
      startedAt: this.startedAt.toISOString(),
      updatedAt: new Date().toISOString(),
      configHash: loaded.configHash,
      healthy: codex === "ready" && healthyProfiles,
      codex,
      profiles,
      routes: this.routes?.list().length ?? 0,
      queues: this.queue?.snapshot() ?? [],
    };
    await writeFileAtomic(
      resolve(loaded.config.service.dataDir, "runtime-status.json"),
      `${JSON.stringify(status, null, 2)}\n`,
    );
  }

  #requireLoaded(): LoadedBridgeConfig {
    if (this.loaded === undefined)
      throw new BridgeError("SERVICE_NOT_STARTED", "Runtime is not started");
    return this.loaded;
  }

  #requireLogger(): Logger {
    if (this.logger === undefined)
      throw new BridgeError("SERVICE_NOT_STARTED", "Runtime is not started");
    return this.logger;
  }
}

const SUPPORTED_MESSAGE_TYPES = new Set(["text", "post", "image", "file"]);
const ATTACHMENT_MESSAGE_TYPES = new Set(["post", "image", "file"]);
const MAX_INPUT_LENGTH = 32_000;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;

function eventIdentity(raw: unknown): string {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "event_id" in raw &&
    typeof raw.event_id === "string"
  ) {
    return raw.event_id;
  }
  return "unknown";
}
