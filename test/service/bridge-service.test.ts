import pino from "pino";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectQueueManager } from "../../src/routing/project-queue.js";
import { RouteTable } from "../../src/routing/route-table.js";
import { ApprovalManager } from "../../src/service/approval-manager.js";
import { BridgeService } from "../../src/service/bridge-service.js";
import type {
  CodexPort,
  FeishuPort,
  RunTurnOptions,
  StatePort,
  ThreadRecord,
} from "../../src/service/ports.js";
import type {
  BridgeConfig,
  InboundMessage,
  ThreadSummary,
  TurnResult,
} from "../../src/types.js";

const projectPath = process.cwd();

function config(): BridgeConfig {
  return {
    version: 1,
    service: {
      dataDir: "./data",
      logLevel: "info",
      maxGlobalConcurrency: 1,
      defaultTurnTimeoutSeconds: 30,
    },
    codex: {
      binary: "codex",
      transport: "stdio",
      defaultSandbox: "workspaceWrite",
      defaultApprovalPolicy: "never",
      allowFullAccess: false,
    },
    bots: [
      {
        id: "main",
        larkProfile: "main",
        enabled: true,
        defaultAllowedUsers: ["ou_owner"],
        routes: [
          {
            chatId: "oc_project",
            name: "project",
            projectPath,
            enabled: true,
            requireMention: true,
          },
        ],
      },
    ],
  };
}

function message(content: string, eventId = "evt_1"): InboundMessage {
  return {
    profile: "main",
    botId: "main",
    eventId,
    messageId: `om_${eventId}`,
    chatId: "oc_project",
    chatType: "group",
    senderId: "ou_owner",
    messageType: "text",
    content,
    createTime: "1",
    receivedAt: Date.now(),
  };
}

describe("BridgeService", () => {
  let threads: ThreadRecord[];
  let current: ThreadRecord | undefined;
  let claimed: Set<string>;
  let replies: string[];
  let reactions: string[];
  let feishu: FeishuPort;
  let codex: CodexPort;
  let state: StatePort;

  beforeEach(() => {
    threads = [];
    current = undefined;
    claimed = new Set();
    replies = [];
    reactions = [];
    feishu = {
      addReaction: vi.fn(async (_p, _m, emojiType) => {
        reactions.push(`add:${emojiType}`);
        return "reaction_1";
      }),
      removeReaction: vi.fn(async (_p, _m, reactionId) => {
        reactions.push(`remove:${reactionId}`);
      }),
      replyText: vi.fn(async (_p, _m, text) => {
        replies.push(text);
      }),
      replyMarkdown: vi.fn(async (_p, _m, text) => {
        replies.push(text);
      }),
    };
    codex = {
      startThread: vi.fn(async (options): Promise<ThreadSummary> => ({
        id: "thr_1",
        name: options.name,
      })),
      resumeThread: vi.fn(async (id) => ({ id })),
      runTurn: vi.fn(async (options): Promise<TurnResult> => ({
        threadId: options.threadId,
        turnId: "turn_1",
        status: "completed",
        finalResponse: "done",
      })),
      interrupt: vi.fn(async () => {}),
      steer: vi.fn(async () => {}),
      listThreads: vi.fn(async () => threads),
      renameThread: vi.fn(async () => {}),
      archiveThread: vi.fn(async () => {}),
    };
    state = {
      claimEvent: vi.fn(async (input) => {
        if (claimed.has(input.eventId)) return false;
        claimed.add(input.eventId);
        return true;
      }),
      completeEvent: vi.fn(async () => {}),
      failEvent: vi.fn(async () => {}),
      getCurrentThread: vi.fn(async () => current),
      setCurrentThread: vi.fn(async (projectId, thread, cwd) => {
        const updated: ThreadRecord = { ...thread, projectId, cwd };
        current = updated;
        const existing = threads.findIndex((item) => item.id === thread.id);
        if (existing === -1) threads.push(updated);
        else threads[existing] = updated;
      }),
      clearCurrentThread: vi.fn(async () => {
        current = undefined;
      }),
      listProjectThreads: vi.fn(async () => threads),
      ownsThread: vi.fn(async (_projectId, id) =>
        threads.some((item) => item.id === id),
      ),
      recordTurn: vi.fn(async () => {}),
    };
  });

  async function service() {
    return new BridgeService(
      await RouteTable.fromConfig(config()),
      new ProjectQueueManager(1),
      feishu,
      codex,
      state,
      new ApprovalManager(),
      pino({ enabled: false }),
      { approvalTimeoutMs: 1000 },
    );
  }

  it("starts a persisted project thread and runs a prompt", async () => {
    const bridge = await service();
    await bridge.handleMessage(message("run tests"));
    expect(codex.startThread).toHaveBeenCalledOnce();
    expect(codex.runTurn).toHaveBeenCalledOnce();
    expect(replies).toEqual(["done"]);
    expect(reactions).toEqual(["add:Typing", "remove:reaction_1"]);
  });

  it("continues processing when reactions are unavailable", async () => {
    feishu.addReaction = vi.fn(async () => {
      throw new Error("missing reaction scope");
    });
    const bridge = await service();
    await bridge.handleMessage(message("run tests"));
    expect(codex.runTurn).toHaveBeenCalledOnce();
    expect(replies).toEqual(["done"]);
    expect(feishu.removeReaction).not.toHaveBeenCalled();
  });

  it("deduplicates events before starting Codex", async () => {
    const bridge = await service();
    await bridge.handleMessage(message("run tests"));
    await bridge.handleMessage(message("run tests"));
    expect(codex.runTurn).toHaveBeenCalledOnce();
  });

  it("handles thread control commands without prompting Codex", async () => {
    const bridge = await service();
    await bridge.handleMessage(message("/new release", "evt_new"));
    await bridge.handleMessage(message("/status", "evt_status"));
    expect(codex.runTurn).not.toHaveBeenCalled();
    expect(replies.join("\n")).toContain("已创建新 thread");
    expect(replies.join("\n")).toContain("项目：project");
  });

  it("silently rejects users outside the route allowlist", async () => {
    const bridge = await service();
    await bridge.handleMessage({ ...message("hello"), senderId: "ou_other" });
    expect(state.claimEvent).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it("handles approval commands outside the occupied project queue", async () => {
    codex.runTurn = vi.fn(
      async (options: RunTurnOptions): Promise<TurnResult> => {
        const decision = await options.onApproval({
          requestId: 7,
          method: "item/fileChange/requestApproval",
          threadId: options.threadId,
          turnId: "turn_approval",
          params: { reason: "test" },
        });
        return {
          threadId: options.threadId,
          turnId: "turn_approval",
          status: "completed",
          finalResponse: decision,
        };
      },
    );
    const bridge = await service();
    const running = bridge.handleMessage(message("change file", "evt_prompt"));
    await vi.waitFor(() => {
      expect(replies.join("\n")).toMatch(/请求编号：[a-f0-9-]+/u);
    });
    const publicId = replies.join("\n").match(/请求编号：([a-f0-9-]+)/u)?.[1];
    expect(publicId).toBeDefined();
    await bridge.handleMessage(
      message(`/approve ${publicId ?? "missing"}`, "evt_approve"),
    );
    await running;
    expect(replies).toContain("approved");
  });
});
