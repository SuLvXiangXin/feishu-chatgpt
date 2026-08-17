import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ResolvedProjectRoute } from "../../src/types.js";
import { BridgeError } from "../../src/errors.js";
import { latestSchemaVersion, StateStore } from "../../src/state/index.js";

function route(id: string, chatId = `oc_${id}`): ResolvedProjectRoute {
  return {
    projectId: id,
    botId: "main",
    larkProfile: "codex-main",
    chatId,
    name: id,
    projectPath: `/tmp/${id}`,
    realProjectPath: `/tmp/${id}`,
    allowedUsers: ["ou_owner1"],
    sandbox: "workspaceWrite",
    approvalPolicy: "never",
    requireMention: true,
    turnTimeoutSeconds: 900,
    skipGitRepoCheck: false,
  };
}

describe("StateStore", () => {
  it("migrates repeatedly and persists projects", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-state-"));
    const path = join(root, "state.sqlite");
    const first = await StateStore.open(path);
    expect(first.schemaVersion).toBe(latestSchemaVersion);
    first.upsertProject(route("project_a"), "hash-a", true, 10);
    first.close();

    const second = await StateStore.open(path);
    expect(second.schemaVersion).toBe(latestSchemaVersion);
    expect(second.getProject("project_a")).toMatchObject({
      chatId: "oc_project_a",
      configHash: "hash-a",
    });
    second.syncProjects([route("project_b")], "hash-b", new Set(), 20);
    expect(second.getProject("project_a")?.enabled).toBe(false);
    expect(second.getProject("project_b")).toMatchObject({
      enabled: false,
      configHash: "hash-b",
    });
    second.close();
  });

  it("atomically claims inbound events and makes outbound parts idempotent", async () => {
    const store = await StateStore.open(":memory:");
    const event = {
      eventId: "event-1",
      profile: "codex-main",
      messageId: "message-1",
      receivedAt: 10,
    };
    expect(store.claimInboundEvent(event)).toBe(true);
    expect(store.claimInboundEvent(event)).toBe(false);
    store.setInboundEventStatus("event-1", "processing");
    expect(
      store.recordOutboundMessage({
        eventId: "event-1",
        idempotencyKey: "reply-1-0",
        partIndex: 0,
        updatedAt: 20,
      }),
    ).toBe(true);
    expect(
      store.recordOutboundMessage({
        eventId: "event-1",
        idempotencyKey: "reply-1-0",
        partIndex: 0,
        updatedAt: 20,
      }),
    ).toBe(false);
    store.setOutboundStatus("reply-1-0", "sent", "out-message", undefined, 30);
    expect(
      store.scalar(
        "SELECT status FROM outbound_messages WHERE idempotency_key = ?",
        "reply-1-0",
      ),
    ).toBe("sent");
    store.close();
  });

  it("keeps threads within their owning project and interrupts unfinished turns after restart", async () => {
    const store = await StateStore.open(":memory:");
    store.upsertProject(route("project_a"), "hash");
    store.upsertProject(route("project_b"), "hash");
    store.createThread({
      threadId: "thread-a",
      projectId: "project_a",
      cwd: "/tmp/project_a",
      now: 10,
    });
    store.createThread({
      threadId: "thread-b",
      projectId: "project_b",
      cwd: "/tmp/project_b",
      now: 10,
    });
    store.setCurrentThread("project_a", "thread-a", 20);
    expect(store.getCurrentThread("project_a")?.threadId).toBe("thread-a");
    store.updateThread("thread-a", {
      displayName: "Named",
      status: "archived",
      lastUsedAt: 21,
    });
    expect(store.getThread("thread-a")).toMatchObject({
      displayName: "Named",
      status: "archived",
      lastUsedAt: 21,
    });
    try {
      store.setCurrentThread("project_a", "thread-b");
      throw new Error("Expected project mismatch");
    } catch (error) {
      expect(error).toBeInstanceOf(BridgeError);
      if (error instanceof BridgeError)
        expect(error.code).toBe("STATE_THREAD_PROJECT_MISMATCH");
    }
    store.claimInboundEvent({
      eventId: "event-a",
      profile: "codex-main",
      messageId: "message-a",
    });
    store.startTurn({
      turnId: "turn-a",
      threadId: "thread-a",
      eventId: "event-a",
      status: "running",
      startedAt: 30,
    });
    expect(store.interruptIncompleteTurns(40)).toBe(1);
    expect(
      store.scalar("SELECT status FROM turns WHERE turn_id = ?", "turn-a"),
    ).toBe("interrupted");
    expect(
      store.scalar("SELECT error_code FROM turns WHERE turn_id = ?", "turn-a"),
    ).toBe("SERVICE_RESTARTED");
    expect(store.clearCurrentThread("project_a")).toBe(true);
    expect(store.clearCurrentThread("project_a")).toBe(false);
    expect(store.getCurrentThread("project_a")).toBeUndefined();
    store.close();
  });

  it("backs up and restores a valid database", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-state-backup-"));
    const store = await StateStore.open(join(root, "state.sqlite"));
    store.upsertProject(route("project_a"), "hash-a");
    const backupPath = join(root, "backups", "state.sqlite");
    await store.backupTo(backupPath);
    store.upsertProject(route("project_b"), "hash-b");
    expect(store.listProjects()).toHaveLength(2);
    await store.restoreFrom(backupPath);
    expect(store.listProjects()).toHaveLength(1);
    expect(store.getProject("project_a")).toBeDefined();
    store.close();
  });
});
