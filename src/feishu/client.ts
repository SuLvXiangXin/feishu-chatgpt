import { isAbsolute, normalize, sep } from "node:path";

import { BridgeError } from "../errors.js";
import { runCli, runJsonCli, type CliRunner } from "./process.js";

export interface FeishuCliClientOptions {
  profile: string;
  binary?: string;
  runner?: CliRunner;
}

export interface ReplyOptions {
  messageId: string;
  content: string;
  format?: "text" | "markdown" | "post";
  title?: string;
  idempotencyKey: string;
  replyInThread?: boolean;
}

export interface ReplyResult {
  messageId: string;
  chatId?: string;
  createTime?: string;
}

export interface ChatSummary {
  chatId: string;
  name?: string;
  description?: string;
  ownerId?: string;
  external?: boolean;
  status?: string;
  raw: Record<string, unknown>;
}

export interface SearchChatsOptions {
  query?: string;
  memberIds?: string[];
  pageSize?: number;
  pageToken?: string;
}

export interface ListChatsOptions {
  pageSize?: number;
  pageToken?: string;
  pageAll?: boolean;
}

export interface DownloadResourceOptions {
  messageId: string;
  fileKey: string;
  type: "image" | "file";
  output: string;
  cwd?: string;
}

export interface MessageDetail {
  messageId: string;
  messageType: string;
  content: string;
  raw: Record<string, unknown>;
}

export class FeishuCliClient {
  private readonly binary: string;
  private readonly runner: CliRunner;

  public constructor(private readonly options: FeishuCliClientOptions) {
    if (options.profile.trim().length === 0) {
      throw new BridgeError(
        "FEISHU_PROFILE_INVALID",
        "profile must not be empty",
      );
    }
    this.binary = options.binary ?? "lark-cli";
    this.runner = options.runner ?? runCli;
  }

  public async addReaction(
    messageId: string,
    emojiType: string,
  ): Promise<string> {
    const args = [
      ...this.baseArgs(),
      "im",
      "reactions",
      "create",
      "--params",
      JSON.stringify({ message_id: required(messageId, "messageId") }),
      "--data",
      JSON.stringify({
        reaction_type: { emoji_type: required(emojiType, "emojiType") },
      }),
      "--as",
      "bot",
      "--format",
      "json",
    ];
    const record = unwrapRecord(
      await runJsonCli(this.runner, this.binary, args),
    );
    const reactionId = stringField(record, "reaction_id");
    if (reactionId === undefined) {
      throw new BridgeError(
        "FEISHU_CLI_INVALID_RESPONSE",
        "reaction response did not contain reaction_id",
      );
    }
    return reactionId;
  }

  public async removeReaction(
    messageId: string,
    reactionId: string,
  ): Promise<void> {
    const args = [
      ...this.baseArgs(),
      "im",
      "reactions",
      "delete",
      "--params",
      JSON.stringify({
        message_id: required(messageId, "messageId"),
        reaction_id: required(reactionId, "reactionId"),
      }),
      "--as",
      "bot",
      "--format",
      "json",
    ];
    await runJsonCli(this.runner, this.binary, args);
  }

  public async reply(options: ReplyOptions): Promise<ReplyResult> {
    const args = [
      ...this.baseArgs(),
      "im",
      "+messages-reply",
      "--message-id",
      required(options.messageId, "messageId"),
    ];
    if (options.format === "post") {
      args.push(
        "--msg-type",
        "post",
        "--content",
        JSON.stringify({
          zh_cn: {
            ...(options.title === undefined ? {} : { title: options.title }),
            content: [[{ tag: "md", text: options.content }]],
          },
        }),
      );
    } else {
      args.push(
        options.format === "markdown" ? "--markdown" : "--text",
        options.content,
      );
    }
    args.push(
      "--idempotency-key",
      required(options.idempotencyKey, "idempotencyKey"),
      "--as",
      "bot",
    );
    if (options.replyInThread === true) args.push("--reply-in-thread");

    const value = await runJsonCli(this.runner, this.binary, args);
    const record = unwrapRecord(value);
    const messageId = stringField(record, "message_id");
    if (messageId === undefined) {
      throw new BridgeError(
        "FEISHU_CLI_INVALID_RESPONSE",
        "reply response did not contain message_id",
      );
    }
    return {
      messageId,
      ...optionalResultField("chatId", stringField(record, "chat_id")),
      ...optionalResultField("createTime", stringField(record, "create_time")),
    };
  }

  public async searchChats(
    options: SearchChatsOptions,
  ): Promise<ChatSummary[]> {
    if (
      (options.query === undefined || options.query.trim().length === 0) &&
      (options.memberIds === undefined || options.memberIds.length === 0)
    ) {
      throw new BridgeError(
        "FEISHU_CHAT_SEARCH_INVALID",
        "chat search requires query or memberIds",
      );
    }
    const args = [...this.baseArgs(), "im", "+chat-search"];
    if (options.query !== undefined) args.push("--query", options.query);
    if (options.memberIds !== undefined && options.memberIds.length > 0) {
      args.push("--member-ids", options.memberIds.join(","));
    }
    if (options.pageSize !== undefined) {
      args.push("--page-size", String(options.pageSize));
    }
    if (options.pageToken !== undefined) {
      args.push("--page-token", options.pageToken);
    }
    args.push("--as", "bot", "--format", "json");
    const value = await runJsonCli(this.runner, this.binary, args);
    return extractChats(value);
  }

  public async listChats(
    options: ListChatsOptions = {},
  ): Promise<ChatSummary[]> {
    const params: Record<string, string> = {};
    if (options.pageSize !== undefined)
      params.page_size = String(options.pageSize);
    if (options.pageToken !== undefined) params.page_token = options.pageToken;
    const args = [...this.baseArgs(), "im", "chats", "list"];
    if (Object.keys(params).length > 0)
      args.push("--params", JSON.stringify(params));
    if (options.pageAll === true) args.push("--page-all");
    args.push("--as", "bot", "--format", "json");
    const value = await runJsonCli(this.runner, this.binary, args);
    return extractChats(value);
  }

  public async getChat(chatId: string): Promise<ChatSummary> {
    const args = [
      ...this.baseArgs(),
      "im",
      "chats",
      "get",
      "--params",
      JSON.stringify({
        chat_id: required(chatId, "chatId"),
        user_id_type: "open_id",
      }),
      "--as",
      "bot",
      "--format",
      "json",
    ];
    const value = await runJsonCli(this.runner, this.binary, args);
    const record = unwrapRecord(value);
    const chat = record.chat;
    const details = isRecord(chat) ? chat : record;
    return toChatSummary({
      ...details,
      chat_id: stringField(details, "chat_id") ?? chatId,
    });
  }

  public async getMessages(messageIds: string[]): Promise<MessageDetail[]> {
    if (messageIds.length < 1 || messageIds.length > 50) {
      throw new BridgeError(
        "FEISHU_MESSAGE_IDS_INVALID",
        "messageIds must contain between 1 and 50 IDs",
      );
    }
    const args = [
      ...this.baseArgs(),
      "im",
      "+messages-mget",
      "--message-ids",
      messageIds.join(","),
      "--as",
      "bot",
      "--format",
      "json",
    ];
    const value = await runJsonCli(this.runner, this.binary, args);
    const record = unwrapRecord(value);
    const messages = Array.isArray(record.messages) ? record.messages : [];
    return messages
      .filter(isRecord)
      .map((message) => ({
        messageId: stringField(message, "message_id") ?? "",
        messageType:
          stringField(message, "msg_type") ??
          stringField(message, "message_type") ??
          "unknown",
        content: stringField(message, "content") ?? "",
        raw: message,
      }))
      .filter((message) => message.messageId !== "");
  }

  public async downloadResource(
    options: DownloadResourceOptions,
  ): Promise<void> {
    validateRelativeOutput(options.output);
    const args = [
      ...this.baseArgs(),
      "im",
      "+messages-resources-download",
      "--message-id",
      required(options.messageId, "messageId"),
      "--file-key",
      required(options.fileKey, "fileKey"),
      "--type",
      options.type,
      "--output",
      options.output,
      "--as",
      "bot",
    ];
    const result = await this.runner(
      this.binary,
      args,
      options.cwd === undefined ? undefined : { cwd: options.cwd },
    );
    if (result.exitCode !== 0) {
      throw new BridgeError(
        "FEISHU_RESOURCE_DOWNLOAD_FAILED",
        `resource download exited with code ${result.exitCode}`,
      );
    }
  }

  private baseArgs(): string[] {
    return ["--profile", this.options.profile];
  }
}

function validateRelativeOutput(output: string): void {
  const value = required(output, "output");
  const normalized = normalize(value);
  if (
    isAbsolute(value) ||
    normalized === ".." ||
    normalized.startsWith(`..${sep}`)
  ) {
    throw new BridgeError(
      "FEISHU_RESOURCE_OUTPUT_INVALID",
      "resource output must be a safe relative path",
    );
  }
}

function required(value: string, name: string): string {
  if (value.trim().length === 0) {
    throw new BridgeError(
      "FEISHU_ARGUMENT_INVALID",
      `${name} must not be empty`,
    );
  }
  return value;
}

function unwrapRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new BridgeError(
      "FEISHU_CLI_INVALID_RESPONSE",
      "lark-cli response must be an object",
    );
  }
  if (isRecord(value.data)) return value.data;
  return value;
}

function extractChats(value: unknown): ChatSummary[] {
  const record = unwrapRecord(value);
  const candidates = record.chats ?? record.items;
  if (!Array.isArray(candidates)) return [];
  return candidates.filter(isRecord).map(toChatSummary);
}

function toChatSummary(record: Record<string, unknown>): ChatSummary {
  const chatId = stringField(record, "chat_id");
  if (chatId === undefined) {
    throw new BridgeError(
      "FEISHU_CLI_INVALID_RESPONSE",
      "chat response did not contain chat_id",
    );
  }
  return {
    chatId,
    ...optionalResultField("name", stringField(record, "name")),
    ...optionalResultField("description", stringField(record, "description")),
    ...optionalResultField("ownerId", stringField(record, "owner_id")),
    ...optionalResultField("external", booleanField(record, "external")),
    ...optionalResultField("status", stringField(record, "chat_status")),
    raw: record,
  };
}

function optionalResultField<K extends string, T>(
  key: K,
  value: T | undefined,
): { [P in K]?: T } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: T });
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function booleanField(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
