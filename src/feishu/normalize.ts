import { BridgeError } from "../errors.js";
import type { InboundMessage } from "../types.js";

export interface NormalizeContext {
  profile: string;
  botId: string;
  receivedAt?: number;
}

export function normalizeInboundEvent(
  value: unknown,
  context: NormalizeContext,
): InboundMessage {
  if (!isRecord(value)) {
    throw invalidEvent("event must be an object");
  }

  const messageId = requiredString(value, "message_id", value.id);
  const chatType = requiredString(value, "chat_type");
  if (chatType !== "p2p" && chatType !== "group") {
    throw invalidEvent("chat_type must be p2p or group");
  }

  const content = value.content;
  if (typeof content !== "string") {
    throw invalidEvent("content must be a string");
  }

  return {
    profile: nonEmptyContext(context.profile, "profile"),
    botId: nonEmptyContext(context.botId, "botId"),
    eventId: requiredString(value, "event_id"),
    messageId,
    chatId: requiredString(value, "chat_id"),
    chatType,
    senderId: requiredString(value, "sender_id"),
    messageType: requiredString(value, "message_type"),
    content,
    createTime: requiredString(value, "create_time"),
    receivedAt: context.receivedAt ?? Date.now(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(
  record: Record<string, unknown>,
  key: string,
  fallback?: unknown,
): string {
  const value = record[key] ?? fallback;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidEvent(`${key} must be a non-empty string`);
  }
  return value;
}

function nonEmptyContext(value: string, key: string): string {
  if (value.trim().length === 0) {
    throw invalidEvent(`${key} must be a non-empty string`);
  }
  return value;
}

function invalidEvent(message: string): BridgeError {
  return new BridgeError("FEISHU_EVENT_INVALID", message);
}
