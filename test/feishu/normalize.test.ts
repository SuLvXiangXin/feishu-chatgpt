import fixture from "../fixtures/feishu/message-receive.json" with { type: "json" };
import { describe, expect, it } from "vitest";

import { normalizeInboundEvent } from "../../src/feishu/normalize.js";

describe("normalizeInboundEvent", () => {
  it("validates and adds bridge routing context", () => {
    expect(
      normalizeInboundEvent(fixture, {
        profile: "main",
        botId: "primary",
        receivedAt: 123,
      }),
    ).toEqual({
      profile: "main",
      botId: "primary",
      eventId: "evt_001",
      messageId: "om_001",
      chatId: "oc_001",
      chatType: "group",
      senderId: "ou_001",
      messageType: "text",
      content: "@Codex please inspect the project",
      createTime: "1786848000000",
      receivedAt: 123,
    });
  });

  it("accepts the documented legacy id alias", () => {
    expect(
      normalizeInboundEvent(
        { ...fixture, message_id: undefined, id: "om_legacy" },
        {
          profile: "main",
          botId: "primary",
        },
      ).messageId,
    ).toBe("om_legacy");
  });

  it.each([
    ["non-object", null],
    ["missing event id", { ...fixture, event_id: undefined }],
    ["invalid chat type", { ...fixture, chat_type: "channel" }],
    ["non-string content", { ...fixture, content: { text: "hello" } }],
    ["missing sender", { ...fixture, sender_id: "" }],
  ])("rejects %s", (_name, event) => {
    expect(() =>
      normalizeInboundEvent(event, { profile: "main", botId: "primary" }),
    ).toThrow(/event|chat_type|content|sender_id/u);
  });
});
