import { randomUUID } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { watchFile, unwatchFile, type Stats } from "node:fs";

import { chmodPrivate } from "../platform/filesystem.js";

export const RELOAD_REQUEST_FILENAME = "reload.request";

export async function ensureReloadRequestFile(path: string): Promise<void> {
  const handle = await open(path, "a", 0o600);
  await handle.close();
  await chmodPrivate(path, 0o600);
}

export async function requestServiceReload(path: string): Promise<void> {
  await writeFile(path, `${randomUUID()}\n`, { mode: 0o600 });
  await chmodPrivate(path, 0o600);
}

export interface ReloadWatcherOptions {
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

export function watchServiceReload(
  path: string,
  onReload: () => void | Promise<void>,
  options: ReloadWatcherOptions = {},
): () => void {
  let pending = Promise.resolve();
  const listener = (current: Stats, previous: Stats): void => {
    if (
      current.mtimeMs === previous.mtimeMs &&
      current.ctimeMs === previous.ctimeMs &&
      current.size === previous.size
    ) {
      return;
    }
    pending = pending.then(onReload).catch((error: unknown) => {
      options.onError?.(error);
    });
  };
  watchFile(path, { interval: options.intervalMs ?? 500 }, listener);
  return () => unwatchFile(path, listener);
}
