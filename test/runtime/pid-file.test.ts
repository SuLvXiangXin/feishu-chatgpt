import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  claimPidFile,
  readPidStatus,
  releasePidFile,
} from "../../src/runtime/pid-file.js";

describe("service PID file", () => {
  it("claims, reports, rejects a duplicate, and releases", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-pid-"));
    const path = join(root, "service.pid");

    await claimPidFile(path);
    await expect(readPidStatus(path)).resolves.toMatchObject({
      running: true,
      pid: process.pid,
    });
    await expect(claimPidFile(path)).rejects.toMatchObject({
      code: "SERVICE_ALREADY_RUNNING",
    });
    await releasePidFile(path);
    await expect(readPidStatus(path)).resolves.toEqual({ running: false });
  });
});
