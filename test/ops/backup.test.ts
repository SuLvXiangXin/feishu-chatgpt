import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createBridgeBackup,
  restoreBridgeBackup,
} from "../../src/ops/backup.js";
import { StateStore } from "../../src/state/index.js";

describe("bridge backup", () => {
  it("backs up and restores config and SQLite with a contained manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-backup-"));
    const configPath = join(root, "bridge.yaml");
    const databasePath = join(root, "bridge.sqlite");
    await writeFile(configPath, "version: 1\nbots: []\n");
    const state = await StateStore.open(databasePath);
    state.claimInboundEvent({
      eventId: "evt_before",
      profile: "main",
      messageId: "om_before",
    });
    const backup = await createBridgeBackup(
      join(root, "backups"),
      configPath,
      state,
      new Date("2026-08-17T00:00:00.000Z"),
    );

    await writeFile(configPath, "changed: true\n");
    state.claimInboundEvent({
      eventId: "evt_after",
      profile: "main",
      messageId: "om_after",
    });
    await restoreBridgeBackup(
      join(backup.directory, "manifest.json"),
      configPath,
      state,
    );

    await expect(readFile(configPath, "utf8")).resolves.toBe(
      "version: 1\nbots: []\n",
    );
    expect(state.scalar("SELECT COUNT(*) FROM inbound_events")).toBe(1);
    state.close();
  });
});
