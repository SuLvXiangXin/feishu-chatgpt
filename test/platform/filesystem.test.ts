import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { chmodPrivate, syncDirectory } from "../../src/platform/filesystem.js";

describe("cross-platform filesystem durability", () => {
  it("skips POSIX-only operations on Windows", async () => {
    await expect(
      syncDirectory("C:\\path-that-does-not-exist", "win32"),
    ).resolves.toBeUndefined();
    await expect(
      chmodPrivate("C:\\path-that-does-not-exist", 0o600, "win32"),
    ).resolves.toBeUndefined();
  });

  it("syncs a real directory on POSIX", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-fsync-"));
    await writeFile(join(root, "file"), "value");
    await expect(
      syncDirectory(root, process.platform),
    ).resolves.toBeUndefined();
  });
});
