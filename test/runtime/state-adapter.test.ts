import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { StatePortAdapter } from "../../src/runtime/adapters.js";
import { StateStore } from "../../src/state/index.js";
import type { ResolvedProjectRoute } from "../../src/types.js";

describe("StatePortAdapter", () => {
  it("persists, renames, archives, and resumes project threads", async () => {
    const projectPath = await realpath(
      await mkdtemp(join(tmpdir(), "bridge-adapter-project-")),
    );
    const store = await StateStore.open(":memory:");
    const route: ResolvedProjectRoute = {
      projectId: "project_12345678901234567890",
      botId: "main",
      larkProfile: "main",
      chatId: "oc_chat",
      name: "project",
      projectPath,
      realProjectPath: projectPath,
      allowedUsers: ["ou_owner"],
      sandbox: "workspaceWrite",
      approvalPolicy: "never",
      requireMention: true,
      turnTimeoutSeconds: 60,
      skipGitRepoCheck: true,
    };
    store.upsertProject(route, "hash");
    const adapter = new StatePortAdapter(store);

    await adapter.setCurrentThread(
      route.projectId,
      { id: "thr_1", name: "First" },
      projectPath,
    );
    await adapter.setCurrentThread(
      route.projectId,
      { id: "thr_1", name: "Renamed" },
      projectPath,
    );
    await expect(
      adapter.getCurrentThread(route.projectId),
    ).resolves.toMatchObject({
      id: "thr_1",
      name: "Renamed",
      status: "active",
    });

    await adapter.clearCurrentThread(route.projectId);
    expect(store.getThread("thr_1")).toMatchObject({ status: "archived" });
    await adapter.setCurrentThread(
      route.projectId,
      { id: "thr_1", name: "Renamed" },
      projectPath,
    );
    expect(store.getThread("thr_1")).toMatchObject({ status: "active" });
    store.close();
  });
});
