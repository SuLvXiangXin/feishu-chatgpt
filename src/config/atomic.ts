import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import { BridgeError } from "../errors.js";
import { syncDirectory } from "../platform/filesystem.js";

const delay = async (milliseconds: number): Promise<void> =>
  await new Promise((resolvePromise) =>
    setTimeout(resolvePromise, milliseconds),
  );

export async function withConfigFileLock<T>(
  configPath: string,
  operation: () => Promise<T>,
  timeoutMilliseconds = 5_000,
): Promise<T> {
  const lockPath = `${configPath}.lock`;
  const deadline = Date.now() + timeoutMilliseconds;
  let handle;
  while (handle === undefined) {
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;
      if (code !== "EEXIST")
        throw new BridgeError(
          "CONFIG_LOCK_FAILED",
          `Could not lock configuration: ${configPath}`,
          error,
        );
      if (Date.now() >= deadline) {
        throw new BridgeError(
          "CONFIG_LOCK_TIMEOUT",
          `Timed out waiting for configuration lock: ${configPath}`,
        );
      }
      await delay(50);
    }
  }

  try {
    await handle.writeFile(`${String(process.pid)}\n`, "utf8");
    await handle.sync();
    return await operation();
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
  }
}

export async function writeFileAtomic(
  path: string,
  contents: string,
): Promise<void> {
  const directory = dirname(path);
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  let temporary;
  try {
    temporary = await open(temporaryPath, "wx", 0o600);
    await temporary.writeFile(contents, "utf8");
    await temporary.sync();
    await temporary.close();
    temporary = undefined;
    await rename(temporaryPath, path);
    await syncDirectory(directory);
  } catch (error) {
    if (temporary !== undefined) await temporary.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw new BridgeError(
      "CONFIG_ATOMIC_WRITE_FAILED",
      `Could not atomically write configuration: ${path}`,
      error,
    );
  }
}
