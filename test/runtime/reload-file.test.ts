import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  ensureReloadRequestFile,
  requestServiceReload,
  watchServiceReload,
} from "../../src/runtime/reload-file.js";

describe("cross-platform reload request file", () => {
  it("notifies a running service without Unix signals", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-reload-"));
    const path = join(root, "reload.request");
    await ensureReloadRequestFile(path);

    let resolveReload!: () => void;
    const reloaded = new Promise<void>((resolve) => {
      resolveReload = resolve;
    });
    const stop = watchServiceReload(path, resolveReload, { intervalMs: 10 });
    try {
      await requestServiceReload(path);
      await expect(
        Promise.race([
          reloaded.then(() => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 1_000),
          ),
        ]),
      ).resolves.toBe(true);
      await expect(readFile(path, "utf8")).resolves.toMatch(/^[0-9a-f-]+\n$/u);
    } finally {
      stop();
    }
  });
});
